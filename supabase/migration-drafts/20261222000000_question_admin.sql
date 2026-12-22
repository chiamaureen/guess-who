BEGIN;
CREATE TABLE public.question_admins (user_id uuid PRIMARY KEY);
CREATE TABLE public.question_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision integer NOT NULL DEFAULT 1,
  state text NOT NULL CHECK(state IN ('draft','pending','rejected','approved','disabled')),
  details jsonb NOT NULL,
  photo bytea NOT NULL CHECK(public.game_engine_webp_valid(photo)),
  person_id uuid UNIQUE REFERENCES public.celebrities(id) ON DELETE RESTRICT,
  reason text NOT NULL DEFAULT '',
  changed timestamptz NOT NULL DEFAULT now(),
  CHECK ((state IN ('approved','disabled')) = (person_id IS NOT NULL))
);
CREATE TABLE public.question_admin_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor uuid NOT NULL,
  target uuid NOT NULL,
  action text NOT NULL,
  note text NOT NULL,
  happened timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.question_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_admins FORCE ROW LEVEL SECURITY;
ALTER TABLE public.question_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_submissions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.question_admin_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_admin_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.question_admins,public.question_submissions,public.question_admin_events FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.question_admins TO service_role;
GRANT SELECT,INSERT,UPDATE ON public.question_submissions TO service_role;
GRANT SELECT,INSERT ON public.question_admin_events TO service_role;

CREATE FUNCTION public.question_admin_action(actor_id uuid, op text, payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  item public.question_submissions;
  grp public.question_groups;
  meta jsonb;
  photo_bytes bytea;
  person uuid;
  note_text text := btrim(coalesce(payload->>'note',''));
  target_id uuid := (payload->>'id')::uuid;
BEGIN
  IF NOT EXISTS(SELECT FROM public.question_admins WHERE user_id=actor_id) THEN RAISE EXCEPTION 'DENIED'; END IF;
  IF op='list' THEN
    RETURN jsonb_build_object(
      'groups', (SELECT coalesce(jsonb_agg(jsonb_build_object('id',g.id,'name',g.name,'category',c.name,'count',(
        SELECT count(DISTINCT p.id) FROM public.celebrity_question_groups m
        JOIN public.celebrities p ON p.id=m.celebrity_id AND p.is_approved
        JOIN public.celebrity_categories cc ON cc.celebrity_id=p.id AND cc.category_id=g.category_id
        WHERE m.group_id=g.id AND EXISTS(SELECT FROM public.game_image_assets a WHERE a.celebrity_id=p.id AND a.is_approved)
      )) ORDER BY g.id),'[]') FROM public.question_groups g JOIN public.categories c ON c.id=g.category_id WHERE g.is_active AND c.is_active),
      'items',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'state',s.state,'revision',s.revision,'details',s.details,'reason',s.reason) ORDER BY changed DESC),'[]') FROM public.question_submissions s),
      'legacy',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name_zh,'active',p.is_approved) ORDER BY p.name_zh),'[]') FROM public.celebrities p WHERE NOT EXISTS(SELECT FROM public.question_submissions s WHERE s.person_id=p.id)),
      'events',(SELECT coalesce(jsonb_agg(e ORDER BY happened DESC),'[]') FROM (SELECT * FROM public.question_admin_events ORDER BY happened DESC LIMIT 100) e)
    );
  END IF;
  IF length(note_text)>500 THEN RAISE EXCEPTION 'INVALID'; END IF;
  IF op='disableLegacy' THEN
    UPDATE public.celebrities p SET is_approved=false WHERE id=target_id AND is_approved
      AND NOT EXISTS(SELECT FROM public.question_submissions s WHERE s.person_id=p.id);
    IF NOT FOUND OR note_text='' THEN RAISE EXCEPTION 'INVALID'; END IF;
  ELSE
    IF target_id IS NOT NULL THEN
      SELECT * INTO item FROM public.question_submissions WHERE id=target_id FOR UPDATE;
      IF NOT FOUND OR item.revision IS DISTINCT FROM (payload->>'revision')::int THEN RAISE EXCEPTION 'STALE'; END IF;
      IF op='photo' THEN RETURN to_jsonb(replace(encode(item.photo,'base64'),chr(10),'')); END IF;
    ELSIF op NOT IN ('draft','submit') THEN RAISE EXCEPTION 'INVALID';
    END IF;
    IF op IN ('draft','submit') THEN
      IF item.state IS NOT NULL AND item.state NOT IN ('draft','rejected') THEN RAISE EXCEPTION 'STALE'; END IF;
      meta := payload->'details';
      photo_bytes := coalesce(decode(payload->>'photo','base64'),item.photo);
      IF meta IS NULL OR jsonb_typeof(meta)<>'object' OR length(meta::text)>12000 OR photo_bytes IS NULL
        OR EXISTS(SELECT FROM unnest(ARRAY['name','qid','group','author','license','source','url','evidence','credit']) k
          WHERE jsonb_typeof(meta->k) IS DISTINCT FROM 'string' OR btrim(coalesce(meta->>k,''))='')
        OR meta->>'qid' !~ '^Q[1-9][0-9]*$' OR meta->>'license' NOT IN ('Public domain','CC0 1.0')
        OR meta->>'source' !~ '^https://[^[:space:]]+$' OR meta->>'url' !~ '^https://[^[:space:]]+$'
        OR meta->>'evidence' !~ '^https://[^[:space:]]+$' THEN RAISE EXCEPTION 'INVALID'; END IF;
      SELECT * INTO grp FROM public.question_groups WHERE id=(meta->>'group')::uuid AND is_active;
      IF NOT FOUND OR (grp.slug='animated-characters' AND coalesce(meta->>'rights','') !~ '^https://[^[:space:]]+$') THEN RAISE EXCEPTION 'INVALID'; END IF;
      IF target_id IS NULL THEN
        INSERT INTO public.question_submissions(state,details,photo) VALUES(CASE WHEN op='draft' THEN 'draft' ELSE 'pending' END,meta,photo_bytes) RETURNING id INTO target_id;
      ELSE
        UPDATE public.question_submissions SET state=CASE WHEN op='draft' THEN 'draft' ELSE 'pending' END,details=meta,photo=photo_bytes,reason='',revision=revision+1,changed=now() WHERE id=target_id;
      END IF;
    ELSIF op IN ('approve','restore') THEN
      IF item.state<>(CASE WHEN op='approve' THEN 'pending' ELSE 'disabled' END) OR note_text=''
        OR payload->'reviewed' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'INVALID'; END IF;
      meta := item.details;
      SELECT g.* INTO grp FROM public.question_groups g JOIN public.categories c ON c.id=g.category_id WHERE g.id=(meta->>'group')::uuid AND g.is_active AND c.is_active;
      IF NOT FOUND THEN RAISE EXCEPTION 'INVALID'; END IF;
      person := item.person_id;
      IF op='approve' THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(12222026);
        IF EXISTS(SELECT FROM public.celebrities WHERE wikidata_id=meta->>'qid' OR lower(btrim(name_zh))=lower(btrim(meta->>'name')))
          OR EXISTS(SELECT FROM public.game_image_assets WHERE sha256(png)=sha256(item.photo)) THEN RAISE EXCEPTION 'DUPLICATE'; END IF;
        INSERT INTO public.celebrities(wikidata_id,name_zh,name_en,subject_type,image_url,image_source,image_author,image_license,image_attribution,is_approved)
          VALUES(meta->>'qid',meta->>'name',nullif(meta->>'english',''),CASE WHEN grp.slug='animated-characters' THEN 'fictional_character' ELSE 'real_person' END,
            meta->>'url',meta->>'source',meta->>'author',meta->>'license',(meta->>'credit')||' · 裁切及轉換 WebP · '||(meta->>'evidence'),true) RETURNING id INTO person;
        INSERT INTO public.celebrity_categories VALUES(person,grp.category_id);
        INSERT INTO public.celebrity_question_groups VALUES(person,grp.id);
        INSERT INTO public.game_image_assets(celebrity_id,png,is_approved) VALUES(person,item.photo,true);
      ELSE
        UPDATE public.celebrities SET is_approved=true WHERE id=person;
      END IF;
      UPDATE public.question_submissions SET state='approved',person_id=person,reason='',revision=revision+1,changed=now() WHERE id=target_id;
    ELSIF (op='reject' AND item.state='pending') OR (op='disable' AND item.state='approved') THEN
      IF note_text='' THEN RAISE EXCEPTION 'INVALID'; END IF;
      IF op='disable' THEN UPDATE public.celebrities SET is_approved=false WHERE id=item.person_id; END IF;
      UPDATE public.question_submissions SET state=CASE WHEN op='disable' THEN 'disabled' ELSE 'rejected' END,reason=note_text,revision=revision+1,changed=now() WHERE id=target_id;
    ELSE RAISE EXCEPTION 'INVALID';
    END IF;
  END IF;
  INSERT INTO public.question_admin_events(actor,target,action,note) VALUES(actor_id,target_id,op,note_text);
  RETURN jsonb_build_object('id',target_id);
END;
$$;
REVOKE ALL ON FUNCTION public.question_admin_action(uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.question_admin_action(uuid,text,jsonb) TO service_role;
COMMIT;
