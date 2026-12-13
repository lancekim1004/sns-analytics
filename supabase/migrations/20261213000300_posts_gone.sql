-- 플랫폼에서 사라진(삭제·비공개) 글 표시.
-- 수집 범위 안에 있어야 할 글이 경고 없는 수집에서 보이지 않으면 그 수집 시각을 적고, 다시 보이면 비운다.
-- 기록은 지우지 않는다. 대시보드는 이 칸이 있는 글을 순위와 합계에서 빼고 따로 보여 준다.
alter table public.posts add column if not exists gone_at timestamptz;

comment on column public.posts.gone_at is '플랫폼에서 처음 보이지 않은 수집 시각(삭제 또는 비공개). 다시 보이면 null';
