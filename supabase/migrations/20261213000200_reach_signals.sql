-- 알고리즘이 글을 밀어 주는지 보는 수치. 새 칸과 새 표만 더한다. 기존 줄은 새 칸이 비어(null) 있다.

-- 게시글: 인스타그램 이 글로 생긴 팔로우·프로필 방문(피드 글), 릴스 넘김 비율(인스타가 준 값 그대로),
--   유튜브 평균 시청 비율(유튜브 분석이 준 값 그대로). 유튜브 평균 시청 시간은 기존 avg_watch_ms 칸에 둔다.
alter table public.post_daily
  add column follows        bigint,
  add column profile_visits bigint,
  add column skip_rate      numeric,
  add column avg_view_pct   numeric;

alter table public.post_hourly
  add column follows        bigint,
  add column profile_visits bigint,
  add column skip_rate      numeric,
  add column avg_view_pct   numeric;

-- 계정: 인스타그램 전날(한국 날짜) 도달을 팔로워·비팔로워로 나눈 값. 인스타는 게시글 단위로는 나눠 주지 않는다.
alter table public.account_daily
  add column reach_followers     bigint,
  add column reach_non_followers bigint;

-- 유튜브 영상별 유입 경로(유튜브 분석 insightTrafficSourceType). 게시일부터 그날까지 누적 조회수를 경로별로.
create table public.post_traffic_daily (
  post_id       bigint      not null references public.posts (id) on delete cascade,
  snapshot_date date        not null,
  source        text        not null,
  views         bigint      not null,
  collected_at  timestamptz not null default now(),
  primary key (post_id, snapshot_date, source)
);
select private.make_owner_read_only('public.post_traffic_daily');
