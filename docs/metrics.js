// 화면에 보여 줄 숫자를 계산하는 순수 함수. 데이터베이스 조회나 화면 그리기와 분리해 시험할 수 있게 한다.
// 원칙: 수집이 빠진 날은 추정하지 않고 null 로 둔다. null 이 섞인 기간 합계와 비교도 null.

export const PLATFORMS = [
  { id: 'youtube', name: '유튜브' },
  { id: 'instagram', name: '인스타그램' },
  { id: 'threads', name: '쓰레드' },
];

const DAY_MS = 86_400_000;
const RUN_TIMEOUT_MS = 10 * 60_000;
const STALE_AFTER_MS = 26 * 3_600_000;

export function koreaToday(now = Date.now()) {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// 조회 결과를 날짜로 찾기 쉬운 모양으로 바꾼다.
export function buildDataset({ accountRows, postRows }) {
  const accounts = new Map(accountRows.map((r) => [`${r.platform}|${r.snapshot_date}`, r]));
  const posts = postRows.map((p) => ({
    ...p,
    daily: new Map((p.post_daily ?? []).map((d) => [d.snapshot_date, d])),
  }));
  const dates = [...new Set(accountRows.map((r) => r.snapshot_date))].sort();
  return { accounts, posts, dates };
}

// 그날 아침 수집 시점까지 24시간 동안의 조회수.
// 플랫폼이 하루 조회수를 주면 그 값, 아니면(유튜브) 게시글별 전날 대비 증가분의 합.
export function dailyViews(ds, platform, date) {
  const acct = ds.accounts.get(`${platform}|${date}`);
  if (!acct) return null;
  if (acct.views_day != null) return acct.views_day;
  const prevAcct = ds.accounts.get(`${platform}|${addDays(date, -1)}`);
  if (!prevAcct) return null;
  let sum = 0;
  for (const post of ds.posts) {
    if (post.platform !== platform) continue;
    const cur = post.daily.get(date);
    if (cur?.views == null) continue;
    const prev = post.daily.get(addDays(date, -1));
    if (prev?.views != null) sum += Math.max(0, cur.views - prev.views);
    else if (Date.parse(post.published_at) >= Date.parse(prevAcct.collected_at)) sum += cur.views;
  }
  return sum;
}

export function windowViews(ds, platform, endDate, days) {
  let sum = 0;
  for (let i = 0; i < days; i++) {
    const v = dailyViews(ds, platform, addDays(endDate, -i));
    if (v == null) return null;
    sum += v;
  }
  return sum;
}

function followersOn(ds, platform, date) {
  return ds.accounts.get(`${platform}|${date}`)?.followers ?? null;
}

function sumAll(values) {
  return values.length && values.every((v) => v != null) ? values.reduce((a, b) => a + b, 0) : null;
}

function change(now, before) {
  return now == null || before == null ? null : now - before;
}

// 홈 요약. endDate 는 가장 최근 수집일.
export function summarize(ds, now = Date.now()) {
  const today = koreaToday(now);
  const endDate = ds.dates.includes(today) ? today : ds.dates.at(-1) ?? today;
  const active = PLATFORMS.filter((p) => ds.dates.some((d) => ds.accounts.has(`${p.id}|${d}`)));

  const rows = active.map((p) => {
    const followers = followersOn(ds, p.id, endDate);
    const followersWeekAgo = followersOn(ds, p.id, addDays(endDate, -7));
    const views7 = windowViews(ds, p.id, endDate, 7);
    const viewsPrev7 = windowViews(ds, p.id, addDays(endDate, -7), 7);
    return {
      platform: p.id,
      name: p.name,
      followers,
      followersChange: change(followers, followersWeekAgo),
      views7,
      viewsChange: change(views7, viewsPrev7),
      viewsPrev7,
    };
  });

  const views7 = sumAll(rows.map((r) => r.views7));
  const viewsPrev7 = sumAll(rows.map((r) => r.viewsPrev7));
  const followers = sumAll(rows.map((r) => r.followers));
  return {
    endDate,
    daysCollected: ds.dates.length,
    total: {
      followers,
      followersChange: sumAll(rows.map((r) => r.followersChange)),
      views7,
      viewsChange: change(views7, viewsPrev7),
      viewsPrev7,
    },
    rows,
  };
}

// 플랫폼별 수집 상태: none(연결 전) | ok | partial(일부 실패) | failed | stale(오래 수집 안 됨)
export function collectionHealth(runs, now = Date.now()) {
  return PLATFORMS.map((p) => {
    const mine = runs
      .filter((r) => r.platform === p.id)
      .map((r) => (r.status === 'running' && now - Date.parse(r.started_at) > RUN_TIMEOUT_MS
        ? { ...r, status: 'failed', error: r.error ?? '시간 초과 (종료 기록 없음)' }
        : r))
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
    const latest = mine.find((r) => r.status !== 'running');
    const lastSuccess = mine.find((r) => r.status === 'success' || r.status === 'partial');
    let state = 'none';
    if (latest) {
      if (latest.status === 'failed') state = 'failed';
      else if (now - Date.parse(lastSuccess.finished_at) > STALE_AFTER_MS) state = 'stale';
      else state = latest.status === 'partial' ? 'partial' : 'ok';
    }
    return {
      platform: p.id,
      name: p.name,
      state,
      lastSuccessAt: lastSuccess?.finished_at ?? null,
      error: state === 'failed' || state === 'partial' ? latest.error : null,
    };
  });
}

// 통합 게시글 순위: 최근 windowDays 일 안에 올린 게시글을 최신 조회수 순으로.
export function rankPosts(ds, windowDays, now = Date.now()) {
  const since = now - windowDays * DAY_MS;
  return ds.posts
    .filter((p) => Date.parse(p.published_at) >= since)
    .map((p) => {
      const latestDate = [...p.daily.keys()].sort().at(-1);
      const latest = latestDate ? p.daily.get(latestDate) : null;
      const prev = latestDate ? p.daily.get(addDays(latestDate, -1)) : null;
      return {
        id: p.id,
        platform: p.platform,
        title: p.title,
        url: p.url,
        format: p.format,
        publishedAt: p.published_at,
        views: latest?.views ?? null,
        likes: latest?.likes ?? null,
        comments: latest?.comments ?? null,
        shares: latest?.shares ?? null,
        viewsChange: change(latest?.views ?? null, prev?.views ?? null),
      };
    })
    .sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}
