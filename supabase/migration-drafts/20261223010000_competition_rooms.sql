-- T01: a match belongs to a room. Rooms without matches keep legacy semantics.
CREATE TABLE public.competition_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES public.rooms(id) ON DELETE RESTRICT,
  match_number integer NOT NULL CHECK (match_number > 0),
  UNIQUE (room_id, match_number)
);
ALTER TABLE public.competition_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competition_matches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.competition_matches FROM PUBLIC, anon, authenticated, service_role;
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
  ELSE
    result := public.room_legacy_action(p_action, p_input);
    IF p_action NOT IN ('get-room-state','close-room','join-room') THEN RETURN result; END IF;
  END IF;

  SELECT * INTO current_match FROM public.competition_matches
    WHERE room_id = (result #>> '{room,id}')::uuid ORDER BY match_number DESC LIMIT 1;
  IF NOT FOUND THEN RETURN result; END IF;
  -- Reject legacy nickname joins in the same transaction until display pairing exists.
  IF p_action = 'join-room' THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
  RETURN result || jsonb_build_object('competition', jsonb_build_object(
    'matchId', current_match.id, 'matchNumber', current_match.match_number));
END;
$$;
REVOKE ALL ON FUNCTION public.room_system_action(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.room_system_action(text,jsonb) TO service_role;
