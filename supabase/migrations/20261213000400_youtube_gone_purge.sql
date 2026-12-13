-- 유튜브에서 사라진 영상 기록의 30일 정리, 정리 기록, 다시 올린 영상 연결.
-- 유튜브 정책 III.E.4(b)(c): 지워진 영상의 정보와 통계는 30일 넘게 두지 않는다
--   - developers.google.com/youtube/terms/developer-policies
-- 사장님이 정한 범위(2026-12-13): 유튜브에서 사라진 영상의 정보, 날짜별·시간별 기록만 지운다.
-- 인스타그램, 쓰레드, 살아 있는 유튜브 영상 기록은 지우지 않는다.

-- 사라진 글을 다시 올렸을 때 새 글을 가리킨다(사라진 쪽에 둔다). 대시보드가 게시 후 같은 시점끼리 비교한다.
-- 사라진 쪽에 두므로 그 글을 지워도 살아 있는 새 글의 줄은 바뀌지 않는다.
alter table public.posts add column if not exists reuploaded_as bigint references public.posts(id) on delete set null;
comment on column public.posts.reuploaded_as is '사라진 글을 다시 올린 새 글의 id. 대시보드 비교용';

-- 무엇을 몇 줄 지웠는지. 제목 같은 영상 정보는 남기지 않는다(그것이 지우는 이유라서).
create table public.purge_log (
  id bigint generated always as identity primary key,
  purged_at timestamptz not null default now(),
  platform public.platform not null,
  post_id bigint not null,
  gone_at timestamptz not null,
  post_rows integer not null,
  daily_rows integer not null,
  hourly_rows integer not null,
  traffic_rows integer not null
);
comment on table public.purge_log is '정책에 따라 지운 사라진 글 기록. 줄 수만 남긴다';
select private.make_owner_read_only('public.purge_log');
revoke insert, update on public.purge_log from service_role;

-- 사라진 지 30일이 지난 유튜브 영상만 지운다. 지우는 사이 수집기가 다시 보았다고 표시하지 못하게 줄을 잠근다.
create function private.purge_gone_youtube()
returns void
language plpgsql
set search_path = ''
as $$
declare
  p record;
  n_daily integer;
  n_hourly integer;
  n_traffic integer;
  n_post integer;
begin
  for p in
    select id, gone_at from public.posts
    where platform = 'youtube' and gone_at is not null and gone_at < now() - interval '30 days'
    for update
  loop
    delete from public.post_daily where post_id = p.id;
    get diagnostics n_daily = row_count;
    delete from public.post_hourly where post_id = p.id;
    get diagnostics n_hourly = row_count;
    delete from public.post_traffic_daily where post_id = p.id;
    get diagnostics n_traffic = row_count;
    delete from public.posts where id = p.id and platform = 'youtube' and gone_at is not null;
    get diagnostics n_post = row_count;
    insert into public.purge_log (platform, post_id, gone_at, post_rows, daily_rows, hourly_rows, traffic_rows)
    values ('youtube', p.id, p.gone_at, n_post, n_daily, n_hourly, n_traffic);
  end loop;
end;
$$;
revoke all on function private.purge_gone_youtube() from public, anon, authenticated, service_role;

-- 매일 05:35 KST(20:35 UTC). 대시보드와 알림의 "지울 날" 계산이 이 시각을 쓴다(docs/metrics.js, notify/rules.ts).
select cron.schedule('purge-gone-youtube', '35 20 * * *', $$select private.purge_gone_youtube()$$);
