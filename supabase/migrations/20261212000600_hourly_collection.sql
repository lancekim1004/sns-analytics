-- 1시간마다 수집.
-- 매일 06시대(KST)에는 지금처럼 90일 안의 모든 글을 읽어 하루 기록을 쓰고,
-- 나머지 매시간에는 팔로워와 올린 지 7일 안의 글만 읽어 시간 기록만 쓴다.
-- 시간 기록은 30일 뒤 지우고 하루 기록만 오래 남긴다.

-- ---------- 실행 종류 ----------
create type public.run_kind as enum ('daily', 'hourly', 'manual');
-- 지금까지의 기록은 모두 매일 아침 수집이었다. 앞으로는 수집기가 종류를 꼭 적는다.
alter table public.collection_runs add column kind public.run_kind not null default 'daily';
alter table public.collection_runs alter column kind drop default;

-- ---------- 시간 기록 ----------
-- captured_at 은 수집한 시각. 같은 실행에서 저장한 줄은 모두 같은 시각을 갖는다.
create table public.account_hourly (
  platform    public.platform not null,
  captured_at timestamptz     not null,
  followers   bigint,
  total_views bigint,
  primary key (platform, captured_at)
);

create table public.post_hourly (
  post_id     bigint      not null references public.posts (id) on delete cascade,
  captured_at timestamptz not null,
  views       bigint,
  likes       bigint,
  comments    bigint,
  shares      bigint,
  primary key (post_id, captured_at)
);
create index post_hourly_captured_idx on public.post_hourly (captured_at);

select private.make_owner_read_only('public.account_hourly');
select private.make_owner_read_only('public.post_hourly');

-- ---------- 예약 실행 ----------
drop function private.invoke_collector(public.platform);
create function private.invoke_collector(target public.platform, kind public.run_kind)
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
    body := jsonb_build_object('platform', target, 'kind', kind),
    timeout_milliseconds := 150000
  );
$$;
revoke all on function private.invoke_collector(public.platform, public.run_kind) from public, anon, authenticated, service_role;

-- pg_cron 은 GMT 기준. 21시 GMT = 06시 KST.
-- 플랫폼마다 0분·5분·10분으로 나눠 부르고, 21시에는 매시간 수집 대신 전체 수집을 한다.
select cron.schedule('collect-youtube',          '0 21 * * *',            $$select private.invoke_collector('youtube', 'daily')$$);
select cron.schedule('collect-instagram',        '5 21 * * *',            $$select private.invoke_collector('instagram', 'daily')$$);
select cron.schedule('collect-threads',          '10 21 * * *',           $$select private.invoke_collector('threads', 'daily')$$);
select cron.schedule('collect-youtube-hourly',   '0 0-20,22-23 * * *',    $$select private.invoke_collector('youtube', 'hourly')$$);
select cron.schedule('collect-instagram-hourly', '5 0-20,22-23 * * *',    $$select private.invoke_collector('instagram', 'hourly')$$);
select cron.schedule('collect-threads-hourly',   '10 0-20,22-23 * * *',   $$select private.invoke_collector('threads', 'hourly')$$);

-- ---------- 정리 ----------
-- 시간 기록은 30일, 예약 실행 기록(cron.job_run_details, Supabase 가 스스로 지우지 않음)은 14일만 둔다.
create function private.prune_history()
returns void
language sql
set search_path = ''
as $$
  delete from public.post_hourly where captured_at < now() - interval '30 days';
  delete from public.account_hourly where captured_at < now() - interval '30 days';
  delete from cron.job_run_details where end_time < now() - interval '14 days';
$$;
revoke all on function private.prune_history() from public, anon, authenticated, service_role;

-- 매일 05:30 KST. 아침 전체 수집 전에 정리한다.
select cron.schedule('prune-history', '30 20 * * *', $$select private.prune_history()$$);

-- ---------- "지금 수집" ----------
-- 수집기가 로그인 사용자 ID 로 소유자인지 확인한다.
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

-- 같은 플랫폼에서 10분 안에 시작한 수집(예약 실행 포함)이 있으면 거절하고 기다릴 초를 돌려준다.
-- 아니면 수집 기록을 만들고 그 번호를 돌려준다. 동시에 눌러도 잠금으로 하나만 통과한다.
create function public.claim_manual_run(target public.platform)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  last_start timestamptz;
  new_id bigint;
begin
  perform pg_advisory_xact_lock(hashtext('claim_manual_run:' || target::text));
  select max(started_at) into last_start from public.collection_runs where platform = target;
  if last_start > now() - interval '10 minutes' then
    return jsonb_build_object(
      'run_id', null,
      'retry_after', ceil(extract(epoch from (last_start + interval '10 minutes' - now())))::int
    );
  end if;
  insert into public.collection_runs (platform, kind) values (target, 'manual') returning id into new_id;
  return jsonb_build_object('run_id', new_id, 'retry_after', null);
end;
$$;
revoke all on function public.claim_manual_run(public.platform) from public, anon, authenticated;
grant execute on function public.claim_manual_run(public.platform) to service_role;
