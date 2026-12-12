-- 수집기 예약 실행. 매일 한국 시간 오전 6시에 플랫폼별로 수집기를 부른다.
-- 수집기 호출용 비밀 값은 데이터베이스 안에서 무작위로 만들어 Vault 에만 둔다(사람이 볼 일 없음).

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

select vault.create_secret(
  encode(extensions.gen_random_bytes(32), 'hex'),
  'collector_secret',
  '예약 실행이 수집기를 부를 때 쓰는 비밀 값'
);

-- 수집기가 받은 값이 맞는지 확인. 수집기(service_role)만 부를 수 있다.
create function public.collector_secret_ok(candidate text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'collector_secret' and decrypted_secret = candidate
  );
$$;
revoke all on function public.collector_secret_ok(text) from public, anon, authenticated;
grant execute on function public.collector_secret_ok(text) to service_role;

create function private.invoke_collector(target public.platform)
returns bigint
language sql
security definer
set search_path = ''
as $$
  select net.http_post(
    url := 'https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/collect',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-collector-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'collector_secret')
    ),
    body := jsonb_build_object('platform', target),
    timeout_milliseconds := 150000
  );
$$;
revoke all on function private.invoke_collector(public.platform) from public, anon, authenticated, service_role;

-- pg_cron 은 UTC 기준. 21:00 UTC = 다음날 06:00 KST.
select cron.schedule('collect-youtube', '0 21 * * *', $$select private.invoke_collector('youtube')$$);
