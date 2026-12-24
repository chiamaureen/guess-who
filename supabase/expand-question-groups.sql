-- Apply only after clients and room-system support ten topics.
DO $expand$
BEGIN
  UPDATE public.categories SET name='YouTuber / 網紅', is_active=true
    WHERE slug='youtubers' AND name IN ('YouTuber','YouTuber / 網紅');
  UPDATE public.question_groups SET name='YouTuber / 網紅', is_active=true
    WHERE slug='taiwan-youtubers' AND name IN ('台灣 YouTuber','YouTuber / 網紅');
  INSERT INTO public.categories(slug,name,is_active)
    VALUES ('taiwan-entertainers','台灣藝人',true) ON CONFLICT (slug) DO NOTHING;
  INSERT INTO public.question_groups(id,slug,name,category_id)
    SELECT gen_random_uuid(),slug,name,id FROM public.categories
    WHERE slug IN ('historical-figures','taiwan-entertainers')
    ON CONFLICT (slug) DO NOTHING;
  IF (SELECT count(*) FROM public.question_groups) <> 10 OR
    (SELECT count(*) FROM public.question_groups g JOIN public.categories c ON c.id=g.category_id
      WHERE g.is_active AND c.is_active AND g.name=c.name AND (g.slug,c.slug,c.name) IN (
        ('historical-figures','historical-figures','歷史人物'),
        ('taiwan-youtubers','youtubers','YouTuber / 網紅'),
        ('taiwan-entertainers','taiwan-entertainers','台灣藝人'))) <> 3
    THEN RAISE EXCEPTION 'Unexpected topic inventory'; END IF;
END
$expand$;
