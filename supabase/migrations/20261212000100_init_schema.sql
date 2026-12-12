-- SNS 통합 분석: 표 4개와 보안 규칙
-- 원칙: 대시보드(authenticated)는 읽기만, 쓰기는 수집기(service_role)만.
-- 소유자 판별은 private.app_owner 에 등록된 사용자 1명으로 한정한다.

create type public.platform as enum ('youtube', 'instagram', 'threads');
create type public.post_format as enum ('video', 'short', 'reel', 'photo', 'carousel', 'text');
create type public.run_status as enum ('running', 'success', 'partial', 'failed');

-- 계정 일별 기록. 플랫폼마다 주는 값이 달라 total_views(누적)와 views_day(하루치)를 따로 둔다.
-- null 은 "그 플랫폼이 이 값을 주지 않음"이고 0 과 구분한다.
create table public.account_daily (
  platform      public.platform not null,
  snapshot_date date            not null default ((now() at time zone 'Asia/Seoul')::date),
  followers     bigint,
  total_views   bigint,
  views_day     bigint,
  collected_at  timestamptz     not null default now(),
  primary key (platform, snapshot_date)
);

create table public.posts (
  id           bigint generated always as identity primary key,
  platform     public.platform    not null,
  external_id  text               not null,
  title        text,
  url          text               not null,
  published_at timestamptz        not null,
  format       public.post_format not null,
  first_seen_at timestamptz       not null default now(),
  unique (platform, external_id)
);
create index posts_platform_published_idx on public.posts (platform, published_at desc);

create table public.post_daily (
  post_id       bigint not null references public.posts (id) on delete cascade,
  snapshot_date date   not null default ((now() at time zone 'Asia/Seoul')::date),
  views         bigint,
  likes         bigint,
  comments      bigint,
  shares        bigint,
  collected_at  timestamptz not null default now(),
  primary key (post_id, snapshot_date)
);
create index post_daily_date_idx on public.post_daily (snapshot_date);

-- 수집 기록. 시작할 때 running 으로 넣고 끝날 때 결과로 바꾼다.
-- 시간 제한으로 함수가 강제 종료되면 running 이 남으므로, 오래된 running 은 실패로 본다.
create table public.collection_runs (
  id             bigint generated always as identity primary key,
  platform       public.platform   not null,
  started_at     timestamptz       not null default now(),
  finished_at    timestamptz,
  status         public.run_status not null default 'running',
  posts_collected integer,
  error          text,
  check ((status = 'running') = (finished_at is null))
);
create index collection_runs_platform_started_idx on public.collection_runs (platform, started_at desc);

-- 소유자 목록. API로 노출되지 않는 private 스키마에 둔다.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table private.app_owner (
  user_id uuid primary key references auth.users (id) on delete cascade
);
create unique index app_owner_single_row on private.app_owner ((true));
alter table private.app_owner enable row level security;
revoke all on private.app_owner from public, anon, authenticated, service_role;

create function private.is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.app_owner where user_id = (select auth.uid()));
$$;
revoke all on function private.is_owner() from public, anon, service_role;
grant usage on schema private to authenticated;
grant execute on function private.is_owner() to authenticated;

-- 권한: 자동 노출이 꺼져 있어도 혹시 남은 기본 권한을 먼저 걷어낸 뒤 필요한 것만 준다.
-- 나중에 표를 추가할 때도 이 함수 한 번으로 같은 규칙을 건다.
create function private.make_owner_read_only(target regclass)
returns void
language plpgsql
set search_path = ''
as $$
begin
  execute format('revoke all on %s from public, anon, authenticated, service_role', target);
  execute format('alter table %s enable row level security', target);
  execute format('grant select on %s to authenticated', target);
  execute format('grant select, insert, update on %s to service_role', target);
  execute format(
    'create policy owner_can_read on %s for select to authenticated using ((select private.is_owner()))',
    target
  );
end
$$;
revoke all on function private.make_owner_read_only(regclass) from public, anon, authenticated, service_role;

select private.make_owner_read_only('public.account_daily');
select private.make_owner_read_only('public.posts');
select private.make_owner_read_only('public.post_daily');
select private.make_owner_read_only('public.collection_runs');
