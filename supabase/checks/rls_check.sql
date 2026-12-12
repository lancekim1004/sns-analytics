-- 보안 규칙 점검. 데이터를 남기지 않도록 마지막에 일부러 오류를 내서 전부 되돌린다.
-- 결과는 오류 메시지로 나온다: "RLS-CHECK PASS (n개 항목)" 또는 "RLS-CHECK FAIL {실패 항목}".
do $$
declare
  owner_id uuid := gen_random_uuid();
  stranger_id uuid := gen_random_uuid();
  test_day constant date := date '2000-01-01';
  test_post bigint;
  t text;
  op text;
  col text;
  n bigint;
  results jsonb := '{}'::jsonb;
  failed jsonb;
  tables text[] := array['account_daily', 'posts', 'post_daily', 'collection_runs', 'token_status'];
  fn text;
  r text;
  writes text[] := array[
    'insert into public.%I default values',
    'update public.%I set %I = %I',
    'delete from public.%I'
  ];
begin
  insert into auth.users (id, aud, role, email)
  values (stranger_id, 'authenticated', 'authenticated', 'stranger@test.invalid');
  -- 소유자는 한 명뿐이다. 이미 등록돼 있으면 그 소유자로 시험하고, 소유자 표는 건드리지 않는다.
  select user_id into owner_id from private.app_owner;
  if owner_id is null then
    owner_id := gen_random_uuid();
    insert into auth.users (id, aud, role, email) values (owner_id, 'authenticated', 'authenticated', 'owner@test.invalid');
    insert into private.app_owner values (owner_id);
  end if;

  -- 수집기(service_role)와 같은 방식(upsert)으로 같은 날 두 번 저장
  set local role service_role;
  for i in 1..2 loop
    insert into public.account_daily (platform, snapshot_date, followers)
    values ('youtube', test_day, i)
    on conflict (platform, snapshot_date) do update set followers = excluded.followers, collected_at = now();

    insert into public.posts (platform, external_id, url, published_at, format)
    values ('youtube', 'rls-test', 'https://example.invalid', now(), 'video')
    on conflict (platform, external_id) do update set url = excluded.url
    returning id into test_post;

    insert into public.post_daily (post_id, snapshot_date, views)
    values (test_post, test_day, i)
    on conflict (post_id, snapshot_date) do update set views = excluded.views, collected_at = now();
  end loop;
  insert into public.collection_runs (platform) values ('youtube');
  insert into public.token_status (platform, expires_at, refreshed_at)
  values ('threads', now() + interval '60 days', now()) on conflict (platform) do nothing;
  update public.collection_runs set status = 'success', finished_at = now() where platform = 'youtube' and status = 'running';
  reset role;

  select count(*) into n from public.account_daily where snapshot_date = test_day;
  results := results || jsonb_build_object('upsert_no_dup:account_daily', n = 1);
  select count(*) into n from public.posts where external_id = 'rls-test';
  results := results || jsonb_build_object('upsert_no_dup:posts', n = 1);
  select count(*) into n from public.post_daily where snapshot_date = test_day;
  results := results || jsonb_build_object('upsert_no_dup:post_daily', n = 1);
  select count(*) into n from public.account_daily where snapshot_date = test_day and followers = 2;
  results := results || jsonb_build_object('upsert_keeps_latest', n = 1);

  foreach t in array tables loop
    col := case t when 'post_daily' then 'post_id' else 'platform' end;
    -- 로그인 안 한 요청: 표 자체에 접근 불가
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    set local role anon;
    begin
      execute format('select count(*) from public.%I', t) into n;
      results := results || jsonb_build_object(t || ':anon_blocked', false);
    exception when insufficient_privilege then
      results := results || jsonb_build_object(t || ':anon_blocked', true);
    end;
    reset role;

    -- 로그인했지만 소유자가 아닌 사용자: 0줄
    perform set_config('request.jwt.claims', json_build_object('sub', stranger_id, 'role', 'authenticated')::text, true);
    set local role authenticated;
    execute format('select count(*) from public.%I', t) into n;
    results := results || jsonb_build_object(t || ':stranger_sees_0', n = 0);
    reset role;

    -- 소유자: 읽기 가능, 쓰기(추가·수정·삭제)는 전부 거부
    perform set_config('request.jwt.claims', json_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
    set local role authenticated;
    execute format('select count(*) from public.%I', t) into n;
    results := results || jsonb_build_object(t || ':owner_reads', n > 0);
    foreach op in array writes loop
      begin
        execute format(op, t, col, col);
        results := results || jsonb_build_object(t || ':owner_denied:' || split_part(op, ' ', 1), false);
      exception when insufficient_privilege then
        results := results || jsonb_build_object(t || ':owner_denied:' || split_part(op, ' ', 1), true);
      end;
    end loop;
    reset role;
  end loop;

  -- 소유자 목록은 로그인 사용자도 직접 못 봄
  set local role authenticated;
  begin
    select count(*) into n from private.app_owner;
    results := results || jsonb_build_object('app_owner_hidden', false);
  exception when insufficient_privilege then
    results := results || jsonb_build_object('app_owner_hidden', true);
  end;
  reset role;

  -- 토큰과 소유자 확인 함수는 수집기(service_role)만 실행 가능
  foreach fn in array array['public.token_get(public.platform)', 'public.token_put(public.platform, text)', 'public.is_app_owner(uuid)'] loop
    foreach r in array array['anon', 'authenticated'] loop
      results := results || jsonb_build_object(fn || ':' || r || '_no_execute', not has_function_privilege(r, fn, 'execute'));
    end loop;
  end loop;

  -- 소유자는 한 명만 등록 가능
  begin
    insert into private.app_owner values (stranger_id);
    results := results || jsonb_build_object('single_owner', false);
  exception when unique_violation then
    results := results || jsonb_build_object('single_owner', true);
  end;

  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into failed
  from jsonb_each(results) where value <> 'true'::jsonb;

  if (select count(*) from jsonb_object_keys(results)) <> 4 + 5 * 6 + 2 + 3 * 2 then
    raise exception 'RLS-CHECK FAIL 항목 수가 예상과 다름: %', results;
  elsif failed = '{}'::jsonb then
    raise exception 'RLS-CHECK PASS (%개 항목)', (select count(*) from jsonb_object_keys(results));
  else
    raise exception 'RLS-CHECK FAIL %', failed;
  end if;
end
$$;
