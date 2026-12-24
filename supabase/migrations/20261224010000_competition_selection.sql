-- T05. Only the future game progression RPC advances selection_round.
ALTER TABLE public.competition_matches
  ADD COLUMN sudden_state text CHECK (sudden_state IN ('ready','playing','draw','A','B')),
  ADD COLUMN sudden_question integer CHECK (sudden_question > 0),
  ADD COLUMN score_a integer NOT NULL DEFAULT 0 CHECK (score_a >= 0),
  ADD COLUMN score_b integer NOT NULL DEFAULT 0 CHECK (score_b >= 0),
  ADD COLUMN cycle_topics uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN first_team text NOT NULL DEFAULT CASE WHEN random() < 0.5 THEN 'A' ELSE 'B' END CHECK (first_team IN ('A','B')),
  ADD COLUMN selection_round smallint NOT NULL DEFAULT 1 CHECK (selection_round BETWEEN 1 AND 3);

GRANT UPDATE (sudden_state,sudden_question,selection_round,cycle_topics,score_a,score_b) ON public.competition_matches TO service_role;

CREATE TABLE public.competition_picks (
  match_id uuid NOT NULL REFERENCES public.competition_matches(id) ON DELETE RESTRICT,
  round_number smallint NOT NULL CHECK (round_number BETWEEN 1 AND 3),
  team text NOT NULL CHECK (team IN ('A','B')),
  topic_id uuid NOT NULL REFERENCES public.question_groups(id) ON DELETE RESTRICT,
  PRIMARY KEY (match_id,round_number,team),
  UNIQUE (match_id,round_number,topic_id)
);
ALTER TABLE public.competition_picks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competition_picks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.competition_picks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.competition_picks TO service_role;

-- T06. A plan is private and provisional. Only actual presentation consumes history.
CREATE TABLE public.competition_plan (
  match_id uuid NOT NULL REFERENCES public.competition_matches(id) ON DELETE RESTRICT,
  -- Round zero has an independent sudden-death question counter.
  round_number smallint NOT NULL CHECK (round_number BETWEEN 0 AND 3),
  position integer NOT NULL CHECK (position > 0 AND (round_number=0 OR position <= 5)),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  advance_confirmed_at timestamptz CHECK (advance_confirmed_at IS NULL OR verdict IS NOT NULL),
  topic_id uuid NOT NULL REFERENCES public.question_groups(id) ON DELETE RESTRICT,
  celebrity_id uuid NOT NULL REFERENCES public.celebrities(id) ON DELETE RESTRICT,
  question_id uuid UNIQUE,
  verdict text CHECK (verdict IN ('A','B','none') AND deadline IS NOT NULL OR verdict IS NULL),
  deadline timestamptz CHECK (deadline IS NULL OR question_id IS NOT NULL),
  game_image_id uuid,
  CHECK ((question_id IS NULL) = (game_image_id IS NULL)),
  FOREIGN KEY (game_image_id,celebrity_id) REFERENCES public.game_image_assets(id,celebrity_id),
  PRIMARY KEY (match_id, round_number, position),
  UNIQUE (match_id, round_number, celebrity_id)
);
ALTER TABLE public.competition_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competition_plan FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.competition_plan FROM PUBLIC, anon, authenticated, service_role;
GRANT UPDATE (question_id,game_image_id,deadline,verdict,revision,advance_confirmed_at) ON public.competition_plan TO service_role;
GRANT SELECT, INSERT ON public.competition_plan TO service_role;

-- Sudden death ignores regulation quotas and topic cycles. Keep candidate identities private.
CREATE FUNCTION public.competition_remaining(p_host uuid)
RETURNS TABLE(topic uuid, person_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $eligible$
  SELECT g.id,v.id FROM public.question_groups g
    JOIN public.categories c ON c.id=g.category_id AND c.is_active
    JOIN public.celebrity_question_groups m ON m.group_id=g.id
    JOIN public.celebrity_categories cc ON cc.category_id=c.id AND cc.celebrity_id=m.celebrity_id
    JOIN public.celebrities v ON v.id=m.celebrity_id AND v.is_approved
    WHERE g.is_active AND EXISTS (SELECT FROM public.game_image_assets a WHERE a.celebrity_id=v.id AND a.is_approved)
      AND NOT EXISTS (SELECT FROM public.host_question_history h WHERE h.host_id=p_host AND h.celebrity_id=v.id)
$eligible$;
REVOKE ALL ON FUNCTION public.competition_remaining(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.competition_remaining(uuid) TO service_role;

-- Retain T01–04 and share their authenticated inventory query with selection.
CREATE OR REPLACE FUNCTION public.room_system_action(p_action text, p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  defaults_a constant text[] := ARRAY['藍隊','紫隊','綠隊','紅隊'];
  defaults_b constant text[] := ARRAY['橘隊','黃隊','粉紅隊','藍隊'];
  custom_a text;
  custom_b text;
  next_palette smallint;
  current_plan public.competition_plan;
  active_round integer;
  active_position integer;
  next_position integer;
  draw_sudden boolean := false;
  person uuid;
  asset uuid;
  photo jsonb;
  presented jsonb;
  summary jsonb;
  owner_id uuid;
  target public.rooms;
  result jsonb;
  current_match public.competition_matches;
  violation_name text;
  inventory jsonb;
  candidates jsonb;
  system_topic uuid;
  picks jsonb;
  starter text;
  active_team text;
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
  ELSIF p_action IN ('competition-image','present-question','display-ready','judge-question','correct-verdict','advance-question','rematch') THEN
    result := public.room_legacy_action('get-room-state',p_input);
    IF p_action IN ('present-question','judge-question','correct-verdict','advance-question','rematch') AND result #>> '{viewer,role}' <> 'host' THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
  ELSIF p_action='close-room' AND EXISTS (
    SELECT FROM public.rooms r JOIN public.competition_matches m ON m.room_id=r.id
    WHERE r.room_code=p_input->>'room_code' AND r.status='playing') THEN
    result := public.room_legacy_action('get-room-state',p_input);
    IF result #>> '{viewer,role}' <> 'host' THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
    UPDATE public.rooms SET status='finished',ended_at=clock_timestamp() WHERE id=(result #>> '{room,id}')::uuid;
    result := public.room_system_lobby((result #>> '{room,id}')::uuid,'host',(result #>> '{viewer,id}')::uuid);
  ELSIF p_action IN ('set-team-names','competition-capacity','pick-topic') THEN
    result := public.room_legacy_action('get-room-state', p_input);
    IF result #>> '{viewer,role}' <> 'host' THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
    IF p_action <> 'pick-topic' AND result #>> '{room,status}' <> 'waiting' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
  ELSE
    result := public.room_legacy_action(p_action, p_input);
    IF p_action NOT IN ('get-room-state','close-room','join-room') THEN RETURN result; END IF;
  END IF;

  SELECT * INTO current_match FROM public.competition_matches
    WHERE room_id = (result #>> '{room,id}')::uuid ORDER BY match_number DESC LIMIT 1;
  -- Legacy join holds the room lock. Failed pairing rolls back the session insert.
  IF NOT FOUND THEN
    IF p_action IN ('set-team-names','competition-capacity','pick-topic','competition-image','present-question','display-ready','judge-question','correct-verdict','advance-question','rematch') OR p_input ? 'display' THEN RAISE EXCEPTION 'NOT_COMPETITION'; END IF;
    RETURN result;
  END IF;
  -- A stale close must roll back even if the legacy action already ran.
  IF p_action='close-room' AND (current_match.match_number>1 OR p_input ? 'match_id')
     AND current_match.id::text IS DISTINCT FROM p_input->>'match_id' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
  IF p_action='rematch' AND current_match.id::text IS DISTINCT FROM p_input->>'match_id' THEN
    IF result #>> '{room,status}' <> 'finished' AND EXISTS (
      SELECT FROM public.competition_matches WHERE room_id=current_match.room_id
        AND match_number=current_match.match_number-1 AND id::text=p_input->>'match_id'
    ) THEN RETURN public.room_system_action('get-room-state',p_input); END IF;
    RAISE EXCEPTION 'STALE_STATE';
  END IF;
  IF p_action = 'join-room' THEN
    IF NOT (p_input ? 'display') THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
    IF jsonb_array_length(result->'players') > 1 THEN RAISE EXCEPTION 'DISPLAY_TAKEN'; END IF;
  END IF;
  -- Room progress is global; position zero is the next round's selection phase.
  active_round := CASE WHEN current_match.sudden_question IS NULL THEN current_match.selection_round ELSE 0 END;
  active_position := coalesce(current_match.sudden_question,
    (result #>> '{room,currentQuestion}')::int - (active_round-1)*5);
  IF p_action='pick-topic' AND result #>> '{room,status}' <> 'waiting'
    AND (result #>> '{room,status}' <> 'playing' OR active_position <> 0) THEN RAISE EXCEPTION 'STALE_STATE'; END IF;

  IF p_action='advance-question' THEN
    IF result #>> '{room,status}' IS DISTINCT FROM 'playing'
      OR current_match.id::text IS DISTINCT FROM p_input->>'match_id' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    SELECT * INTO current_plan FROM public.competition_plan
      WHERE match_id=current_match.id AND question_id::text=p_input->>'question_id' FOR UPDATE;
    IF NOT FOUND OR current_plan.verdict IS NULL
      OR current_plan.revision::text IS DISTINCT FROM p_input->>'revision' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    IF current_plan.advance_confirmed_at IS NOT NULL THEN
      -- Only the most recent transition can be replayed.
      IF NOT ((active_round=0 AND current_plan.round_number=0 AND current_plan.position=active_position
          AND current_match.sudden_state IN ('draw','A','B'))
        OR (current_plan.round_number=active_round AND current_plan.position=active_position-1)
        OR (current_plan.position=5 AND active_position=0 AND current_plan.round_number=active_round-1)
        OR (current_plan.position=5 AND active_position=5 AND current_plan.round_number=3 AND active_round=3))
        THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    ELSE
      IF current_plan.round_number<>active_round OR current_plan.position<>active_position
        OR jsonb_array_length(result->'players')<>1 THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
      UPDATE public.competition_plan SET advance_confirmed_at=clock_timestamp()
        WHERE question_id=current_plan.question_id;
      IF active_round=0 THEN
        IF current_plan.verdict='none' THEN
          draw_sudden := true;
        ELSE
          UPDATE public.competition_matches SET sudden_state=current_plan.verdict
            WHERE id=current_match.id RETURNING * INTO current_match;
        END IF;
      ELSIF active_position < 5 THEN
        next_position := active_position+1;
      ELSIF active_round < 3 THEN
        UPDATE public.competition_matches SET selection_round=selection_round+1
          WHERE id=current_match.id RETURNING * INTO current_match;
        active_round := current_match.selection_round;
        active_position := 0;
      ELSIF current_match.score_a=current_match.score_b THEN
        UPDATE public.competition_matches SET sudden_state=CASE
          WHEN EXISTS (SELECT FROM public.competition_remaining((result #>> '{viewer,id}')::uuid))
          THEN 'ready' ELSE 'draw' END
          WHERE id=current_match.id RETURNING * INTO current_match;
      END IF;
    END IF;
  END IF;
  IF p_action='present-question' AND p_input->>'round'='0' THEN
    IF result #>> '{room,status}' IS DISTINCT FROM 'playing'
      OR current_match.id::text IS DISTINCT FROM p_input->>'match_id'
      OR jsonb_array_length(result->'players')<>1 THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    IF current_match.sudden_state='ready' THEN
      draw_sudden := true;
    ELSIF NOT coalesce(current_match.sudden_state='playing' AND active_round=0 AND active_position=1,false) THEN
      RAISE EXCEPTION 'STALE_STATE';
    END IF;
  ELSIF p_action='present-question' THEN
    IF current_match.id::text IS DISTINCT FROM p_input->>'match_id'
      OR current_match.selection_round::text IS DISTINCT FROM p_input->>'round'
      OR jsonb_array_length(result->'players') <> 1
      OR result #>> '{room,status}' NOT IN ('waiting','playing') THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    IF active_position=0 OR result #>> '{room,status}'='waiting' THEN
      next_position := 1;
    ELSIF active_position<>1 OR active_round=0 THEN RAISE EXCEPTION 'STALE_STATE';
    END IF;
  END IF;
  IF draw_sudden THEN
    -- Choose a topic uniformly first, then a person within it. Check history again
    -- after the teams have chosen their representatives, under the host lock.
    WITH pool AS MATERIALIZED (
      SELECT * FROM public.competition_remaining((result #>> '{viewer,id}')::uuid)
    ), chosen AS (SELECT topic FROM pool GROUP BY topic ORDER BY random() LIMIT 1)
    INSERT INTO public.competition_plan(match_id,round_number,position,topic_id,celebrity_id)
      SELECT current_match.id,0,coalesce(current_match.sudden_question,0)+1,topic,person_id
      FROM pool JOIN chosen USING (topic) ORDER BY random() LIMIT 1;
    IF FOUND THEN
      UPDATE public.competition_matches SET sudden_state='playing',sudden_question=coalesce(sudden_question,0)+1
        WHERE id=current_match.id RETURNING * INTO current_match;
      active_round := 0;
      next_position := current_match.sudden_question;
    ELSE
      UPDATE public.competition_matches SET sudden_state='draw'
        WHERE id=current_match.id RETURNING * INTO current_match;
    END IF;
  END IF;
  IF next_position IS NOT NULL THEN
      -- The host and room are locked by the authenticated legacy read. A plan
      -- can age while another room consumes history, so check it at presentation.
      SELECT p.celebrity_id, a.id INTO person, asset
        FROM public.competition_plan p
        JOIN public.question_groups g ON g.id=p.topic_id AND g.is_active
        JOIN public.categories c ON c.id=g.category_id AND c.is_active
        JOIN public.celebrity_question_groups m ON m.group_id=g.id AND m.celebrity_id=p.celebrity_id
        JOIN public.celebrity_categories cc ON cc.category_id=c.id AND cc.celebrity_id=p.celebrity_id
        JOIN public.celebrities v ON v.id=p.celebrity_id AND v.is_approved
        JOIN public.game_image_assets a ON a.celebrity_id=p.celebrity_id AND a.is_approved
        WHERE p.match_id=current_match.id AND p.round_number=active_round AND p.position=next_position
          AND p.question_id IS NULL ORDER BY a.id LIMIT 1;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
      INSERT INTO public.host_question_history(host_id,celebrity_id)
        VALUES ((result #>> '{viewer,id}')::uuid, person) ON CONFLICT DO NOTHING;
      IF NOT FOUND THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
      UPDATE public.competition_plan SET question_id=gen_random_uuid(), game_image_id=asset
        WHERE match_id=current_match.id AND round_number=active_round AND position=next_position;
      UPDATE public.rooms SET status='playing', current_question=CASE WHEN active_round=0 THEN 15 ELSE (active_round-1)*5+next_position END, started_at=coalesce(started_at,clock_timestamp())
        WHERE id=current_match.room_id;
      result := public.room_system_lobby(current_match.room_id,'host',(result #>> '{viewer,id}')::uuid);
      active_position := next_position;
  END IF;
  IF p_action IN ('judge-question','correct-verdict') THEN
    IF result #>> '{room,status}' IS DISTINCT FROM 'playing'
      OR current_match.id::text IS DISTINCT FROM p_input->>'match_id'
      OR coalesce(p_input->>'verdict','') NOT IN ('A','B','none') THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    SELECT * INTO current_plan FROM public.competition_plan
      WHERE match_id=current_match.id AND round_number=active_round
        AND position=active_position
        AND question_id::text=p_input->>'question_id' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    -- The host can credit a spoken answer even after time runs out.
    IF current_plan.deadline IS NULL THEN RAISE EXCEPTION 'NOT_READY'; END IF;
    IF current_plan.advance_confirmed_at IS NOT NULL THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    IF p_action='correct-verdict' THEN
      IF current_plan.verdict IS NULL OR (p_input->>'revision') IS NULL OR NOT (
        current_plan.revision=(p_input->>'revision')::int OR
        (current_plan.revision-1=(p_input->>'revision')::int AND current_plan.verdict=p_input->>'verdict')
      ) THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    ELSIF current_plan.verdict IS NOT NULL AND current_plan.verdict IS DISTINCT FROM p_input->>'verdict' THEN
      RAISE EXCEPTION 'STALE_STATE';
    END IF;
    IF current_plan.verdict IS DISTINCT FROM p_input->>'verdict' THEN
      UPDATE public.competition_plan SET verdict=p_input->>'verdict',revision=revision+1
        WHERE question_id=current_plan.question_id;
      UPDATE public.competition_matches
        SET score_a=score_a - CASE WHEN current_plan.verdict='A' THEN 1 ELSE 0 END
                            + CASE WHEN p_input->>'verdict'='A' THEN 1 ELSE 0 END,
            score_b=score_b - CASE WHEN current_plan.verdict='B' THEN 1 ELSE 0 END
                            + CASE WHEN p_input->>'verdict'='B' THEN 1 ELSE 0 END
        WHERE id=current_match.id RETURNING * INTO current_match;
    END IF;
  END IF;
  IF p_action='display-ready' THEN
    IF result #>> '{viewer,role}' IS DISTINCT FROM 'player' THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
    IF result #>> '{room,status}' IS DISTINCT FROM 'playing'
      OR current_match.id::text IS DISTINCT FROM p_input->>'match_id'
      OR (p_input->>'elapsed_ms')::int NOT BETWEEN 0 AND 10000 THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    -- The authenticated room read holds the room lock. Late retries can only
    -- shorten the initial window, never extend an existing deadline.
    UPDATE public.competition_plan SET deadline=clock_timestamp() +
      (10000-(p_input->>'elapsed_ms')::int) * interval '1 millisecond'
      WHERE match_id=current_match.id AND round_number=active_round
        AND position=active_position
        AND question_id::text=p_input->>'question_id' AND deadline IS NULL;
  END IF;
  IF result #>> '{room,status}' = 'playing' AND active_position>0 THEN
    SELECT jsonb_build_object('id',p.question_id,'round',p.round_number,'number',p.position,
      'scores',jsonb_build_array(current_match.score_a,current_match.score_b)) ||
      CASE WHEN p.deadline IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
        'deadline',floor(extract(epoch FROM p.deadline)*1000),
        'serverNow',floor(extract(epoch FROM clock_timestamp())*1000)) END ||
      CASE WHEN p.verdict IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('verdict',p.verdict,'revision',p.revision,'locked',p.advance_confirmed_at IS NOT NULL) END ||
      CASE WHEN result #>> '{viewer,role}'='host' OR p.verdict IS NOT NULL THEN jsonb_build_object('answer',coalesce(v.name_zh,v.name_en))
           ELSE '{}'::jsonb END,
      CASE WHEN p_action='competition-image' THEN jsonb_build_object('png',encode(a.png,'base64'),'topic',g.name) END
      INTO presented, photo
      FROM public.competition_plan p JOIN public.celebrities v ON v.id=p.celebrity_id AND v.is_approved
      JOIN public.game_image_assets a ON a.id=p.game_image_id AND a.is_approved
      JOIN public.question_groups g ON g.id=p.topic_id
      WHERE p.match_id=current_match.id AND p.round_number=active_round
        AND p.position=active_position AND p.question_id IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
  END IF;
  IF p_action='display-ready' AND presented->>'id' IS DISTINCT FROM p_input->>'question_id'
    THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
  IF p_action='competition-image' THEN
    IF photo IS NULL OR presented->>'id' IS DISTINCT FROM p_input->>'question_id' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    RETURN photo;
  END IF;
  IF p_action = 'pick-topic' AND jsonb_array_length(result->'players') <> 1 THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
  -- Only confirmed verdicts count. Round 0 is separate from the three
  -- regulation rows. Each row is [A points, B points, unanswered].
  IF presented->>'locked'='true' AND (current_match.sudden_state IN ('draw','A','B')
    OR (current_match.sudden_state IS NULL AND active_round=3 AND active_position=5)) THEN
    WITH scores AS (
      SELECT round_number, count(*) FILTER (WHERE verdict='A') AS a,
        count(*) FILTER (WHERE verdict='B') AS b, count(*) FILTER (WHERE verdict='none') AS missed
      FROM public.competition_plan
      WHERE match_id=current_match.id AND advance_confirmed_at IS NOT NULL
      GROUP BY round_number
    )
    SELECT jsonb_build_object(
      'winner',CASE WHEN sum(a)>sum(b) THEN 'A' WHEN sum(b)>sum(a) THEN 'B' ELSE 'draw' END,
      'totals',jsonb_build_array(sum(a),sum(b)),
      'rounds',jsonb_agg(jsonb_build_array(a,b,missed) ORDER BY round_number) FILTER (WHERE round_number>0),
      'extra',CASE WHEN current_match.sudden_state IS NOT NULL THEN
        coalesce((SELECT jsonb_build_array(a,b,missed) FROM scores WHERE round_number=0),'[0,0,0]'::jsonb) END
    ) INTO summary FROM scores
    HAVING count(*) FILTER (WHERE round_number>0 AND a+b+missed=5)=3
      AND sum(a)=current_match.score_a AND sum(b)=current_match.score_b;
  END IF;
  IF p_action IN ('competition-capacity','rematch') OR
     ((result #>> '{room,status}' = 'waiting' OR (result #>> '{room,status}'='playing' AND active_position=0)) AND jsonb_array_length(result->'players') = 1) THEN
    SELECT host_id INTO owner_id FROM public.rooms WHERE id = current_match.room_id;
    -- Only aggregate overlap counts travel to the Edge function. The browser
    -- receives per-topic totals, never identities or membership combinations.

      WITH topics AS (
        SELECT g.id, g.name, g.category_id, g.is_active AND c.is_active AS active,
          1 << (row_number() OVER (ORDER BY g.id)::int - 1) AS flag
        FROM public.question_groups g JOIN public.categories c ON c.id = g.category_id
      ), people AS (
        SELECT p.id, bit_or(t.flag) AS mask
        FROM topics t JOIN public.celebrity_question_groups m ON m.group_id = t.id
        JOIN public.celebrities p ON p.id = m.celebrity_id AND p.is_approved
        JOIN public.celebrity_categories cc ON cc.celebrity_id = p.id AND cc.category_id = t.category_id
        WHERE t.active AND EXISTS (SELECT FROM public.game_image_assets a WHERE a.celebrity_id = p.id AND a.is_approved)
          AND NOT EXISTS (SELECT FROM public.host_question_history h
            WHERE h.host_id = owner_id AND h.celebrity_id = p.id)
        GROUP BY p.id
      ), buckets AS (SELECT mask, count(*) AS count FROM people GROUP BY mask)
      SELECT jsonb_build_object(
        'cycleTopics', current_match.cycle_topics,
        'topics', (SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'active', active) ORDER BY id) FROM topics),
        'buckets', coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY mask) FROM buckets b), '[]'::jsonb))
      , CASE WHEN p_action='pick-topic' AND p_input ? 'plan'
          THEN (SELECT jsonb_agg(to_jsonb(p)) FROM people p) END
      INTO inventory, candidates;
    IF p_action = 'competition-capacity' THEN RETURN inventory; END IF;
    IF p_action='rematch' THEN
      IF summary IS NULL OR jsonb_array_length(result->'players')<>1 THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
      -- The Edge planner checks all three rounds. Compare its exact input again
      -- under the authenticated host and room locks before inserting anything.
      IF NOT p_input ? 'inventory' THEN RETURN jsonb_build_object('inventory',inventory); END IF;
      IF inventory IS DISTINCT FROM p_input->'inventory' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
      custom_a := nullif(current_match.team_a,defaults_a[current_match.palette+1]);
      custom_b := nullif(current_match.team_b,defaults_b[current_match.palette+1]);
      SELECT i INTO next_palette FROM generate_series(0,3) i
        WHERE i<>current_match.palette
          AND coalesce(custom_a,defaults_a[i+1])<>coalesce(custom_b,defaults_b[i+1])
          AND custom_a IS DISTINCT FROM defaults_a[i+1]
          AND custom_b IS DISTINCT FROM defaults_b[i+1]
        ORDER BY random() LIMIT 1;
      INSERT INTO public.competition_matches(room_id,match_number,palette,team_a,team_b)
        VALUES(current_match.room_id,current_match.match_number+1,next_palette,
          coalesce(custom_a,defaults_a[next_palette+1]),coalesce(custom_b,defaults_b[next_palette+1]));
      UPDATE public.rooms SET status='waiting',current_question=0,started_at=NULL WHERE id=current_match.room_id;
      RETURN public.room_system_action('get-room-state',p_input);
    END IF;
    starter := CASE WHEN current_match.selection_round = 2 THEN
      CASE current_match.first_team WHEN 'A' THEN 'B' ELSE 'A' END ELSE current_match.first_team END;
    SELECT coalesce(jsonb_object_agg(team,topic_id), '{}'::jsonb) INTO picks
      FROM public.competition_picks WHERE match_id=current_match.id AND round_number=current_match.selection_round;
    active_team := CASE WHEN NOT picks ? starter THEN starter
      WHEN NOT picks ? 'A' THEN 'A' WHEN NOT picks ? 'B' THEN 'B' END;

    -- The Edge planner checked this exact snapshot. The legacy authorization
    -- path owns the host and room locks throughout this second transaction.
    IF p_action = 'pick-topic' THEN
      IF current_match.id::text IS DISTINCT FROM p_input->>'match_id'
        OR current_match.selection_round::text IS DISTINCT FROM p_input->>'round'
        OR active_team IS NULL OR active_team IS DISTINCT FROM p_input->>'turn'
        OR picks IS DISTINCT FROM p_input->'picks'
        OR inventory IS DISTINCT FROM p_input->'inventory' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
      IF p_input->>'topic_id' IN (picks->>'A',picks->>'B') OR NOT EXISTS (
        SELECT FROM jsonb_array_elements(inventory->'topics') t
        WHERE t->>'id'=p_input->>'topic_id' AND t->>'active'='true'
      ) THEN RAISE EXCEPTION 'INVALID_GROUPS'; END IF;
      INSERT INTO public.competition_picks VALUES
        (current_match.id,current_match.selection_round,active_team,(p_input->>'topic_id')::uuid);
      picks := picks || jsonb_build_object(active_team,p_input->>'topic_id');
      active_team := CASE WHEN NOT picks ? 'A' THEN 'A' WHEN NOT picks ? 'B' THEN 'B' END;
      IF active_team IS NULL THEN
        -- Number shuffled candidates once per bucket, then match each slot without replacement.
        WITH slots AS (
          SELECT ord, (v->>'topic_id')::uuid AS topic, (v->>'mask')::int AS mask,
            row_number() OVER (PARTITION BY (v->>'mask')::int ORDER BY ord) AS n
          FROM jsonb_array_elements(p_input->'plan') WITH ORDINALITY AS x(v,ord)
        ), pool AS (
          SELECT id, mask, row_number() OVER (PARTITION BY mask ORDER BY random()) AS n
          FROM jsonb_to_recordset(candidates) AS p(id uuid, mask int)
        )
        INSERT INTO public.competition_plan(match_id,round_number,position,topic_id,celebrity_id)
        SELECT current_match.id, current_match.selection_round, s.ord, s.topic, p.id
        FROM slots s JOIN pool p USING (mask,n)
        JOIN jsonb_array_elements(inventory->'topics') WITH ORDINALITY AS t(v,idx)
          ON (t.v->>'id')::uuid=s.topic AND (s.mask & (1 << (t.idx::int-1))) <> 0;
        IF NOT (SELECT count(*)=5 AND count(*) FILTER (WHERE topic_id=(picks->>'A')::uuid)=2
            AND count(*) FILTER (WHERE topic_id=(picks->>'B')::uuid)=2 AND count(DISTINCT topic_id)=3
            FROM public.competition_plan WHERE match_id=current_match.id AND round_number=current_match.selection_round)
          THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
        -- The planner may start a new cycle partway through this round.
        -- Persist its boundary atomically with the plan, never on a read or retry.
        UPDATE public.competition_matches SET cycle_topics = ARRAY(
          SELECT value::uuid FROM jsonb_array_elements_text(p_input->'cycle_topics')
        ) WHERE id=current_match.id;
      END IF;
    END IF;
    IF active_team IS NULL THEN
      SELECT topic_id INTO system_topic FROM public.competition_plan
        WHERE match_id=current_match.id AND round_number=current_match.selection_round
        AND topic_id NOT IN ((picks->>'A')::uuid,(picks->>'B')::uuid);
    END IF;
    result := result || jsonb_build_object('selection_input',jsonb_build_object(
      'round',current_match.selection_round,'turn',active_team,'starter',starter,'systemTopicId',system_topic,'picks',picks,'inventory',inventory));
  END IF;
  IF p_action = 'set-team-names' THEN
    IF current_match.id::text IS DISTINCT FROM p_input->>'match_id' THEN RAISE EXCEPTION 'STALE_STATE'; END IF;
    UPDATE public.competition_matches SET team_a = p_input->>'team_a', team_b = p_input->>'team_b'
      WHERE id = current_match.id RETURNING * INTO current_match;
  END IF;
  RETURN result || jsonb_build_object('players', '[]'::jsonb, 'competition', jsonb_build_object(
    'summary',summary,'suddenState',current_match.sudden_state,'question',presented,'palette', current_match.palette,
    'teamNames', jsonb_build_array(
      coalesce(current_match.team_a, defaults_a[current_match.palette+1]),
      coalesce(current_match.team_b, defaults_b[current_match.palette+1])),
    'paired', jsonb_array_length(result->'players') = 1,
    'matchId', current_match.id, 'matchNumber', current_match.match_number));
END;
$$;
REVOKE ALL ON FUNCTION public.room_system_action(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.room_system_action(text,jsonb) TO service_role;
