-- T01: a match belongs to a room. Rooms without matches keep legacy semantics.
CREATE TABLE public.competition_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES public.rooms(id) ON DELETE RESTRICT,
  match_number integer NOT NULL CHECK (match_number > 0),
  palette smallint NOT NULL DEFAULT floor(random()*4) CHECK (palette BETWEEN 0 AND 3),
  team_a text CHECK (length(btrim(team_a)) BETWEEN 1 AND 20),
  team_b text CHECK (length(btrim(team_b)) BETWEEN 1 AND 20),
  CHECK ((team_a IS NULL) = (team_b IS NULL) AND team_a IS DISTINCT FROM team_b OR (team_a IS NULL AND team_b IS NULL)),
  UNIQUE (room_id, match_number)
);
ALTER TABLE public.competition_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competition_matches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.competition_matches FROM PUBLIC, anon, authenticated, service_role;
GRANT UPDATE (team_a,team_b) ON public.competition_matches TO service_role;
GRANT SELECT, INSERT ON public.competition_matches TO service_role;

-- Keep the existing RPC contract and its host/room authorization for legacy actions.
ALTER FUNCTION public.room_system_action(text,jsonb) RENAME TO room_legacy_action;
CREATE FUNCTION public.room_system_action(p_action text, p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  owner_id uuid;
  target public.rooms;
  result jsonb;
  current_match public.competition_matches;
  violation_name text;
BEGIN
  IF p_action = 'create-room' AND p_input->>'mode' = 'competition' THEN
    SELECT id INTO owner_id FROM public.hosts WHERE credential_hash = p_input->>'host_hash' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHORIZED'; END IF;
    UPDATE public.hosts SET last_seen_at = clock_timestamp() WHERE id = owner_id;
    SELECT * INTO target FROM public.rooms WHERE host_token_hash = p_input->>'room_token_hash' FOR UPDATE;
    IF FOUND THEN
      IF target.host_id <> owner_id THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
      IF target.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'ROOM_EXPIRED'; END IF;
      IF NOT EXISTS (SELECT FROM public.competition_matches WHERE room_id = target.id) THEN
        RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT';
      END IF;
    ELSE
      IF (SELECT count(*) FROM public.rooms WHERE host_id = owner_id AND status IN ('waiting','playing')
          AND expires_at > clock_timestamp()) >= 5 THEN RAISE EXCEPTION 'ROOM_LIMIT'; END IF;
      BEGIN
        INSERT INTO public.rooms(room_code, host_id, host_token_hash)
          VALUES (p_input->>'room_code', owner_id, p_input->>'room_token_hash') RETURNING * INTO target;
      EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS violation_name = CONSTRAINT_NAME;
        IF violation_name = 'rooms_room_code_key' THEN RAISE EXCEPTION 'ROOM_CODE_COLLISION'; END IF;
        RAISE;
      END;
      INSERT INTO public.competition_matches(room_id, match_number) VALUES (target.id, 1);
    END IF;
    result := public.room_system_lobby(target.id, 'host', owner_id);
  ELSIF p_action IN ('set-team-names','competition-capacity') THEN
    result := public.room_legacy_action('get-room-state', p_input);
    IF result #>> '{viewer,role}' <> 'host' THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
    IF result #>> '{room,status}' <> 'waiting' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
  ELSE
    result := public.room_legacy_action(p_action, p_input);
    IF p_action NOT IN ('get-room-state','close-room','join-room') THEN RETURN result; END IF;
  END IF;

  SELECT * INTO current_match FROM public.competition_matches
    WHERE room_id = (result #>> '{room,id}')::uuid ORDER BY match_number DESC LIMIT 1;
  -- Legacy join holds the room lock. Failed pairing rolls back the session insert.
  IF NOT FOUND THEN
    IF p_action IN ('set-team-names','competition-capacity') OR p_input ? 'display' THEN RAISE EXCEPTION 'NOT_COMPETITION'; END IF;
    RETURN result;
  END IF;
  IF p_action = 'join-room' THEN
    IF NOT (p_input ? 'display') THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
    IF jsonb_array_length(result->'players') > 1 THEN RAISE EXCEPTION 'DISPLAY_TAKEN'; END IF;
  END IF;
  IF p_action = 'competition-capacity' THEN
    -- Only aggregate overlap counts travel to the Edge function. The browser
    -- receives per-topic totals, never identities or membership combinations.
    RETURN (
      WITH topics AS (
        SELECT g.id, g.name, g.category_id, g.is_active AND c.is_active AS active,
          1 << (row_number() OVER (ORDER BY g.id)::int - 1) AS flag
        FROM public.question_groups g JOIN public.categories c ON c.id = g.category_id
      ), people AS (
        SELECT bit_or(t.flag) AS mask
        FROM topics t JOIN public.celebrity_question_groups m ON m.group_id = t.id
        JOIN public.celebrities p ON p.id = m.celebrity_id AND p.is_approved
        JOIN public.celebrity_categories cc ON cc.celebrity_id = p.id AND cc.category_id = t.category_id
        WHERE t.active AND EXISTS (SELECT FROM public.game_image_assets a WHERE a.celebrity_id = p.id AND a.is_approved)
          AND NOT EXISTS (SELECT FROM public.host_question_history h
            WHERE h.host_id = (result #>> '{viewer,id}')::uuid AND h.celebrity_id = p.id)
        GROUP BY p.id
      ), buckets AS (SELECT mask, count(*) AS count FROM people GROUP BY mask)
      SELECT jsonb_build_object(
        'topics', (SELECT jsonb_agg(jsonb_build_object('name', name, 'active', active) ORDER BY id) FROM topics),
        'buckets', coalesce((SELECT jsonb_agg(to_jsonb(b)) FROM buckets b), '[]'::jsonb))
    );
  END IF;
  IF p_action = 'set-team-names' THEN
    IF current_match.id::text IS DISTINCT FROM p_input->>'match_id' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    UPDATE public.competition_matches SET team_a = p_input->>'team_a', team_b = p_input->>'team_b'
      WHERE id = current_match.id RETURNING * INTO current_match;
  END IF;
  RETURN result || jsonb_build_object('players', '[]'::jsonb, 'competition', jsonb_build_object(
    'palette', current_match.palette,
    'teamNames', jsonb_build_array(
      coalesce(current_match.team_a, (ARRAY['藍隊','紫隊','綠隊','紅隊'])[current_match.palette+1]),
      coalesce(current_match.team_b, (ARRAY['橘隊','黃隊','粉紅隊','藍隊'])[current_match.palette+1])),
    'paired', jsonb_array_length(result->'players') = 1,
    'matchId', current_match.id, 'matchNumber', current_match.match_number));
END;
$$;
REVOKE ALL ON FUNCTION public.room_system_action(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.room_system_action(text,jsonb) TO service_role;
