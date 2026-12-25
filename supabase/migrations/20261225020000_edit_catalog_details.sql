BEGIN;
-- Edit a reviewed submission in place, retaining its identity, photo and publication state.
CREATE OR REPLACE FUNCTION public.question_admin_action(actor_id uuid, op text, payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  entry jsonb;
  current_person public.celebrities;
  enable_person boolean := op='bulkEnable';
  item public.question_submissions;
  grp public.question_groups;
  previous_group public.question_groups;
  meta jsonb;
  photo_bytes bytea;
  asset_id uuid;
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
      'catalog',(SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',p.id,'name',p.name_zh,'active',p.is_approved,'created',p.created_at,
        'version',p.updated_at,'submission',s.id,
        'categories',ARRAY(SELECT c.name FROM public.celebrity_categories m
          JOIN public.categories c ON c.id=m.category_id WHERE m.celebrity_id=p.id ORDER BY c.name),
        'canEnable',EXISTS(SELECT FROM public.game_image_assets a WHERE a.celebrity_id=p.id AND a.is_approved)
          AND (s.state IS NOT DISTINCT FROM 'disabled' OR EXISTS(
            SELECT FROM public.question_admin_events e WHERE e.target=p.id AND e.action IN ('disableLegacy','bulkDisable')))
        ) ORDER BY p.created_at DESC,p.id),'[]') FROM public.celebrities p
          LEFT JOIN public.question_submissions s ON s.person_id=p.id),
      'legacy',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name_zh,'active',p.is_approved) ORDER BY p.name_zh),'[]') FROM public.celebrities p WHERE NOT EXISTS(SELECT FROM public.question_submissions s WHERE s.person_id=p.id)),
      'events',(SELECT coalesce(jsonb_agg(e ORDER BY happened DESC),'[]') FROM (SELECT * FROM public.question_admin_events ORDER BY happened DESC LIMIT 100) e)
    );
  END IF;
  IF op IN ('bulkApprove','bulkReject') THEN
    IF jsonb_typeof(payload->'rows') IS DISTINCT FROM 'array' OR length(note_text)>500
      THEN RAISE EXCEPTION 'INVALID'; END IF;
    IF jsonb_array_length(payload->'rows') NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'INVALID'; END IF;
    -- Acquire all submission locks before the single-review approval lock.
    PERFORM s.id FROM public.question_submissions s
      JOIN jsonb_array_elements(payload->'rows') r ON s.id=(r->>'id')::uuid
      WHERE s.state='pending' AND s.revision=(r->>'revision')::int
      ORDER BY s.id FOR UPDATE OF s;
    FOR entry IN SELECT value FROM jsonb_array_elements(payload->'rows') ORDER BY (value->>'id')::uuid LOOP
      IF entry->>'id' IS NULL OR entry->>'revision' IS NULL THEN RAISE EXCEPTION 'INVALID'; END IF;
      IF op='bulkApprove' AND entry->'reviewed' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'INVALID'; END IF;
      IF NOT EXISTS(SELECT FROM public.question_submissions WHERE id=(entry->>'id')::uuid
        AND revision=(entry->>'revision')::int AND state='pending') THEN RAISE EXCEPTION 'STALE'; END IF;
      PERFORM public.question_admin_action(actor_id,CASE WHEN op='bulkApprove' THEN 'approve' ELSE 'reject' END,
        jsonb_build_object('id',entry->>'id','revision',entry->'revision','reviewed',entry->'reviewed','note',note_text));
    END LOOP;
    RETURN jsonb_build_object('count',jsonb_array_length(payload->'rows'));
  END IF;
  IF op IN ('bulkEnable','bulkDisable') THEN
    IF jsonb_typeof(payload->'rows') IS DISTINCT FROM 'array'
      OR jsonb_array_length(payload->'rows') NOT BETWEEN 1 AND 500
      OR (enable_person AND payload->'reviewed' IS DISTINCT FROM 'true'::jsonb)
    THEN RAISE EXCEPTION 'INVALID'; END IF;
    -- Lock submissions before people, in consistent order. A stale row aborts the whole batch.
    FOR entry IN SELECT value FROM jsonb_array_elements(payload->'rows') ORDER BY (value->>'id')::uuid LOOP
      person := (entry->>'id')::uuid;
      SELECT * INTO item FROM public.question_submissions WHERE person_id=person FOR UPDATE;
      SELECT * INTO current_person FROM public.celebrities WHERE id=person FOR UPDATE;
      IF NOT FOUND OR current_person.updated_at IS DISTINCT FROM (entry->>'version')::timestamptz
        OR current_person.is_approved=enable_person
        OR (item.id IS NOT NULL AND item.state<>(CASE WHEN enable_person THEN 'disabled' ELSE 'approved' END))
      THEN RAISE EXCEPTION 'STALE'; END IF;
      IF enable_person AND (
        NOT EXISTS(SELECT FROM public.game_image_assets WHERE celebrity_id=person AND is_approved)
        OR (item.id IS NULL AND NOT EXISTS(SELECT FROM public.question_admin_events
          WHERE target=person AND action IN ('disableLegacy','bulkDisable')))
      ) THEN RAISE EXCEPTION 'INVALID'; END IF;
      UPDATE public.celebrities SET is_approved=enable_person WHERE id=person;
      UPDATE public.question_submissions SET state=CASE WHEN enable_person THEN 'approved' ELSE 'disabled' END,
        revision=revision+1,reason='',changed=now() WHERE person_id=person;
      INSERT INTO public.question_admin_events(actor,target,action,note)
        VALUES(actor_id,coalesce(item.id,person),op,'');
    END LOOP;
    RETURN jsonb_build_object('count',jsonb_array_length(payload->'rows'));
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
      IF op='photo' THEN
        photo_bytes := item.photo;
        IF item.game_image_id IS NOT NULL THEN
          SELECT png INTO STRICT photo_bytes FROM public.game_image_assets
            WHERE id=item.game_image_id AND celebrity_id=item.person_id;
        END IF;
        RETURN to_jsonb(replace(encode(photo_bytes,'base64'),chr(10),''));
      END IF;
    ELSIF op NOT IN ('draft','submit') THEN RAISE EXCEPTION 'INVALID';
    END IF;
    IF op IN ('draft','submit','edit') THEN
      IF op='edit' THEN
        IF item.state NOT IN ('approved','disabled') OR item.person_id IS NULL OR payload ? 'photo' THEN RAISE EXCEPTION 'INVALID'; END IF;
      ELSIF item.state IS NOT NULL AND item.state NOT IN ('draft','rejected') THEN RAISE EXCEPTION 'STALE'; END IF;
      meta := payload->'details';
      IF jsonb_typeof(meta)='object' AND meta ? 'qid' THEN
        IF jsonb_typeof(meta->'qid') NOT IN ('string','null') THEN RAISE EXCEPTION 'INVALID'; END IF;
        IF coalesce(btrim(meta->>'qid'),'')='' THEN meta := meta - 'qid'; END IF;
      END IF;
      photo_bytes := coalesce(decode(payload->>'photo','base64'),item.photo);
      IF meta IS NULL OR jsonb_typeof(meta)<>'object' OR length(meta::text)>12000 OR (op<>'edit' AND photo_bytes IS NULL)
        OR EXISTS(SELECT FROM unnest(ARRAY['name','group','author','source','url']) k
          WHERE jsonb_typeof(meta->k) IS DISTINCT FROM 'string' OR btrim(coalesce(meta->>k,''))='')
        OR (meta ? 'qid' AND meta->>'qid' !~ '^Q[1-9][0-9]*$')
        OR meta->>'source' !~ '^https://[^[:space:]]+$' OR meta->>'url' !~ '^https://[^[:space:]]+$' THEN RAISE EXCEPTION 'INVALID'; END IF;
      IF meta->>'group' !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'INVALID'; END IF;
      SELECT * INTO grp FROM public.question_groups WHERE id=(meta->>'group')::uuid AND is_active;
      IF NOT FOUND THEN RAISE EXCEPTION 'INVALID'; END IF;
      IF op='edit' THEN
        IF NOT EXISTS(SELECT FROM public.categories WHERE id=grp.category_id AND is_active)
          OR (meta ? 'english' AND jsonb_typeof(meta->'english')<>'string')
          OR meta - ARRAY['group','name','english','qid','source','url','author'] <> '{}'::jsonb
          THEN RAISE EXCEPTION 'INVALID'; END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(12222026);
        person := item.person_id;
        SELECT * INTO STRICT current_person FROM public.celebrities WHERE id=person FOR UPDATE;
        IF EXISTS(SELECT FROM public.celebrities WHERE id<>person AND
            (wikidata_id=meta->>'qid' OR lower(btrim(name_zh))=lower(btrim(meta->>'name'))))
          THEN RAISE EXCEPTION 'DUPLICATE'; END IF;
        -- Do not allow the form to overwrite existing rights or attribution declarations.
        meta := (item.details - ARRAY['group','name','english','qid','source','url','author']) || meta;
        IF grp.id<>(item.details->>'group')::uuid THEN
          SELECT * INTO STRICT previous_group FROM public.question_groups WHERE id=(item.details->>'group')::uuid;
          DELETE FROM public.celebrity_question_groups WHERE celebrity_id=person AND group_id=previous_group.id;
          IF NOT FOUND THEN RAISE EXCEPTION 'STALE'; END IF;
          INSERT INTO public.celebrity_categories VALUES(person,grp.category_id) ON CONFLICT DO NOTHING;
          INSERT INTO public.celebrity_question_groups VALUES(person,grp.id) ON CONFLICT DO NOTHING;
          IF previous_group.category_id<>grp.category_id AND NOT EXISTS(
            SELECT FROM public.celebrity_question_groups m JOIN public.question_groups g ON g.id=m.group_id
            WHERE m.celebrity_id=person AND g.category_id=previous_group.category_id
          ) THEN
            DELETE FROM public.celebrity_categories WHERE celebrity_id=person AND category_id=previous_group.category_id;
          END IF;
        END IF;
        UPDATE public.celebrities SET name_zh=btrim(meta->>'name'),name_en=nullif(btrim(meta->>'english'),''),
          wikidata_id=meta->>'qid', image_source=meta->>'source', image_url=meta->>'url', image_author=meta->>'author',
          subject_type=CASE WHEN grp.slug='animated-characters' THEN 'fictional_character' ELSE 'real_person' END,
          image_attribution=CASE WHEN (meta->>'author',meta->>'source') IS NOT DISTINCT FROM
            (item.details->>'author',item.details->>'source') THEN current_person.image_attribution
            ELSE coalesce(meta->>'credit',meta->>'author')||' · 裁切及轉換 WebP · '||coalesce(meta->>'evidence',meta->>'source') END
          WHERE id=person;
        UPDATE public.question_submissions SET details=meta,revision=revision+1,changed=now() WHERE id=target_id;
        INSERT INTO public.question_admin_events(actor,target,action,note) VALUES(actor_id,target_id,op,note_text);
        RETURN jsonb_build_object('id',target_id);
      END IF;
      -- Keep earlier declarations only when still bound to the same work and source.
      meta := meta - ARRAY['license','credit','rights','evidence'];
      IF item.photo=photo_bytes AND (item.details - ARRAY['license','credit','rights','evidence','name','english'])
          = (meta - ARRAY['name','english']) THEN
        meta := meta || jsonb_strip_nulls(jsonb_build_object('license',item.details->'license',
          'credit',item.details->'credit','rights',item.details->'rights','evidence',item.details->'evidence'));
      END IF;
      IF target_id IS NULL THEN
        INSERT INTO public.question_submissions(state,details,photo) VALUES(CASE WHEN op='draft' THEN 'draft' ELSE 'pending' END,meta,photo_bytes) RETURNING id INTO target_id;
      ELSE
        UPDATE public.question_submissions SET state=CASE WHEN op='draft' THEN 'draft' ELSE 'pending' END,details=meta,photo=photo_bytes,reason='',revision=revision+1,changed=now() WHERE id=target_id;
      END IF;
    ELSIF op IN ('approve','restore') THEN
      IF item.state<>(CASE WHEN op='approve' THEN 'pending' ELSE 'disabled' END)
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
            meta->>'url',meta->>'source',meta->>'author',coalesce(meta->>'license','詳見來源頁面'),
            coalesce(meta->>'credit',meta->>'author')||' · 裁切及轉換 WebP · '||coalesce(meta->>'evidence',meta->>'source'),true) RETURNING id INTO person;
        INSERT INTO public.celebrity_categories VALUES(person,grp.category_id);
        INSERT INTO public.celebrity_question_groups VALUES(person,grp.id);
        INSERT INTO public.game_image_assets(celebrity_id,png,is_approved) VALUES(person,item.photo,true) RETURNING id INTO asset_id;
      ELSE
        asset_id := item.game_image_id;
        UPDATE public.celebrities SET is_approved=true WHERE id=person;
      END IF;
      UPDATE public.question_submissions SET state='approved',person_id=person,game_image_id=asset_id,photo=NULL,reason='',revision=revision+1,changed=now() WHERE id=target_id;
    ELSIF (op='reject' AND item.state='pending') OR (op='disable' AND item.state='approved') THEN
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
