-- 인스타그램 게시글의 저장·도달·평균 시청 시간 칸, 게시 후 24시간 조회수 보기.
-- 지우거나 바꾸는 기존 기록은 없다. 새 칸은 기존 줄에서 비어(null) 있다.

alter table public.post_daily
  add column saves        bigint,
  add column reach        bigint,
  add column avg_watch_ms bigint;

alter table public.post_hourly
  add column saves        bigint,
  add column reach        bigint,
  add column avg_watch_ms bigint;

-- 게시 후 24시간에 가장 가까운 시간 기록(앞뒤 1시간 안). 계산하지 않고 그때 받은 값을 그대로 보여 준다.
-- 시간 기록이 30일 뒤 지워지므로 이 보기도 최근 30일 글만 갖는다(유튜브 통계 30일 보관 한도 안).
-- security_invoker: 읽는 사람의 권한과 행 수준 보안 규칙이 그대로 적용된다.
create view public.post_first_day with (security_invoker = true) as
select distinct on (h.post_id)
  h.post_id,
  h.captured_at,
  h.views
from public.post_hourly h
join public.posts p on p.id = h.post_id
where h.views is not null
  and h.captured_at between p.published_at + interval '23 hours' and p.published_at + interval '25 hours'
order by h.post_id, abs(extract(epoch from h.captured_at - (p.published_at + interval '24 hours')));

revoke all on public.post_first_day from public, anon, authenticated, service_role;
grant select on public.post_first_day to authenticated;
