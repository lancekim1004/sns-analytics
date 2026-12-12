-- 웹 푸시 알림. 새 표 2개, 열쇠 보관 함수, 알림 함수 예약 실행만 더한다. 기존 표는 건드리지 않는다.
--
-- 두 표는 대시보드(로그인 사용자)가 읽을 수 없다. 알림 함수(service_role)만 쓴다.

-- 푸시 받을 기기. 대시보드의 "알림 켜기"가 알림 함수를 거쳐 넣는다.
create table public.push_subscriptions (
  id bigint generated always as identity primary key,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  last_success_at timestamptz,
  last_error text
);

-- 보낸 알림 기록. 같은 알림을 두 번 보내지 않으려고 key 를 고유하게 둔다.
--   sent_at 이 비어 있으면: silent 면 처음 켤 때 조용히 기록한 지난 기록, 아니면 밤이라 아침에 보낼 알림.
--   resolved_at: 고장 알림의 복구 알림까지 보낸 시각.
create table public.notifications (
  key text primary key,
  kind text not null,
  title text,
  body text,
  urgent boolean not null default false,
  silent boolean not null default false,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  resolved_at timestamptz
);

do $$
declare t text;
begin
  foreach t in array array['public.push_subscriptions', 'public.notifications'] loop
    execute format('revoke all on %s from public, anon, authenticated, service_role', t);
    execute format('alter table %s enable row level security', t);
  end loop;
end $$;
grant select, insert, update, delete on public.push_subscriptions to service_role;
grant select, insert, update on public.notifications to service_role;

-- 푸시 보내는 서버의 열쇠(VAPID). 사람이 볼 일 없이 알림 함수가 처음 쓸 때 만들어 Vault 에 둔다.
-- 이미 있으면 그 값을, 없으면 받은 값을 저장하고 돌려준다.
create function public.webpush_keys(candidate text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  stored text;
begin
  select decrypted_secret into stored from vault.decrypted_secrets where name = 'webpush_vapid';
  if stored is null then
    perform vault.create_secret(candidate, 'webpush_vapid', '웹 푸시 보내는 서버 열쇠 (알림 함수가 만듦)');
    stored := candidate;
  end if;
  return stored;
end;
$$;
revoke all on function public.webpush_keys(text) from public, anon, authenticated;
grant execute on function public.webpush_keys(text) to service_role;

-- 알림 함수 예약 실행. 수집기와 같은 비밀 값으로 부른다.
create function private.invoke_notifier(kind text)
returns bigint
language sql
security definer
set search_path = ''
as $$
  select net.http_post(
    url := 'https://yjnauikzzpcarcvpxhmv.supabase.co/functions/v1/notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-collector-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'collector_secret')
    ),
    body := jsonb_build_object('kind', kind),
    timeout_milliseconds := 60000
  );
$$;
revoke all on function private.invoke_notifier(text) from public, anon, authenticated, service_role;

-- pg_cron 은 GMT 기준. 매시 20분(수집 3개가 끝난 뒤), 주간 요약은 월요일 08:00 KST(일요일 23:00 GMT).
select cron.schedule('notify-hourly', '20 * * * *', $$select private.invoke_notifier('hourly')$$);
select cron.schedule('notify-weekly', '0 23 * * 0', $$select private.invoke_notifier('weekly')$$);
