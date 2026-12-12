-- 메타(인스타그램·쓰레드) 토큰 보관과 상태 표시, 인스타그램 예약 실행.
--
-- 토큰 값은 Vault 에만 둔다(이름 token_<플랫폼>). 수집기가 갱신한 토큰을 다시 써야 해서
-- Edge Function 비밀 값이 아니라 Vault 를 쓴다. 읽기·쓰기 함수는 service_role 만 실행할 수 있다.
-- 대시보드에는 토큰 값 없이 만료 시각만 보이는 token_status 표를 연다.

create table public.token_status (
  platform public.platform primary key,
  account_name text,
  scopes text[] not null default '{}',
  expires_at timestamptz not null,
  refreshed_at timestamptz not null,
  updated_at timestamptz not null default now()
);
select private.make_owner_read_only('public.token_status');

-- 인자를 platform 형으로 받아 token_ 으로 시작하는 이름만 다룬다(collector_secret 등은 못 읽는다).
create function public.token_get(target public.platform)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'token_' || target::text;
$$;

create function public.token_put(target public.platform, value text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  secret_id uuid;
begin
  select id into secret_id from vault.secrets where name = 'token_' || target::text;
  if secret_id is null then
    perform vault.create_secret(value, 'token_' || target::text, 'SNS 수집기 플랫폼 토큰 (자동 갱신)');
  else
    perform vault.update_secret(secret_id, value);
  end if;
end;
$$;

revoke all on function public.token_get(public.platform) from public, anon, authenticated;
revoke all on function public.token_put(public.platform, text) from public, anon, authenticated;
grant execute on function public.token_get(public.platform) to service_role;
grant execute on function public.token_put(public.platform, text) to service_role;

-- 연결 시작은 대시보드에 로그인한 소유자만 할 수 있다. 수집기가 로그인 사용자 ID 로 확인한다.
create function public.is_app_owner(uid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.app_owner where user_id = uid);
$$;
revoke all on function public.is_app_owner(uuid) from public, anon, authenticated;
grant execute on function public.is_app_owner(uuid) to service_role;

-- 매일 06:05 KST (cron 은 GMT 기준). 유튜브와 5분 간격을 둔다.
select cron.schedule('collect-instagram', '5 21 * * *', $$select private.invoke_collector('instagram')$$);
