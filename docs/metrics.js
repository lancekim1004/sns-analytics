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
// 평소 대비 배율을 내려면 비교할 같은 플랫폼 게시글이 이만큼은 있어야 한다.
export const MIN_PEERS = 3;

export function koreaToday(now = Date.now()) {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

// 게시한 날(한국 날짜).
export function publishedDay(post) {
  return koreaToday(Date.parse(post.published_at));
}

function latestSnapshot(post, onOrBefore = '9999-12-31') {
  const date = [...post.daily.keys()].filter((d) => d <= onOrBefore).sort().at(-1);
  return date ? { date, ...post.daily.get(date) } : null;
}

// 조회 결과를 날짜로 찾기 쉬운 모양으로 바꾼다.
// post_hourly 는 게시글마다 가장 최근 시간 기록 하나만, accountHourlyRows 는 최근 것부터 받는다.
// firstDayRows 는 게시 후 24시간 무렵에 받은 조회수(post_first_day 보기, 최근 30일 글만).
export function buildDataset({ accountRows, postRows, accountHourlyRows = [], firstDayRows = [] }) {
  const accounts = new Map(accountRows.map((r) => [`${r.platform}|${r.snapshot_date}`, r]));
  const firstDay = new Map(firstDayRows.map((r) => [r.post_id, { views: r.views, at: r.captured_at }]));
  const posts = postRows.map((p) => ({
    ...p,
    daily: new Map((p.post_daily ?? []).map((d) => [d.snapshot_date, d])),
    latestHourly: p.post_hourly?.[0] ?? null,
    firstDay: firstDay.get(p.id) ?? null,
  }));
  const dates = [...new Set(accountRows.map((r) => r.snapshot_date))].sort();
  const latestAccountHourly = new Map();
  for (const r of accountHourlyRows) {
    const seen = latestAccountHourly.get(r.platform);
    if (!seen || r.captured_at > seen.captured_at) latestAccountHourly.set(r.platform, r);
  }
  return { accounts, posts, dates, latestAccountHourly };
}

// 지금 보여 줄 게시글 수치: 마지막 하루 기록과 마지막 시간 기록 중 더 최근 것.
// 올린 지 7일 안의 글은 매시간 새로 받으니 보통 시간 기록이 더 최근이다.
// 저장·도달·평균 시청 시간은 인스타그램만 있고, 다른 플랫폼은 null.
export function currentPostValues(post) {
  const daily = latestSnapshot(post);
  const hourly = post.latestHourly;
  const values = (row, at) => ({
    views: row?.views ?? null,
    likes: row?.likes ?? null,
    comments: row?.comments ?? null,
    shares: row?.shares ?? null,
    saves: row?.saves ?? null,
    reach: row?.reach ?? null,
    avgWatchMs: row?.avg_watch_ms ?? null,
    at,
  });
  if (hourly && (!daily || Date.parse(hourly.captured_at) >= Date.parse(daily.collected_at ?? `${daily.date}T00:00:00+09:00`))) {
    return values(hourly, hourly.captured_at);
  }
  return values(daily, daily?.collected_at ?? null);
}

// 지금 팔로워 수: 그날 하루 기록과 마지막 시간 기록 중 더 최근 것.
function currentFollowers(ds, platform, date) {
  const daily = ds.accounts.get(`${platform}|${date}`);
  const hourly = ds.latestAccountHourly?.get(platform);
  if (hourly && (!daily || Date.parse(hourly.captured_at) >= Date.parse(daily.collected_at))) return hourly.followers;
  return daily?.followers ?? null;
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

// 조회수 카드에 보여 줄 값.
// 7일 치 하루 조회수가 있으면 7일 합계와 지난주 비교, 그보다 짧으면 계산되는 최근 n일 합계,
// 하루 조회수가 아직 없으면(첫날 등) 최근 게시글의 누적 조회수.
export function viewsFigure(ds, platformIds, endDate) {
  if (!platformIds.length) return { kind: 'cumulative', days: 0, value: null, change: null, prev: null };
  const dayTotal = (date) => {
    const values = platformIds.map((id) => dailyViews(ds, id, date));
    return values.every((v) => v != null) ? values.reduce((a, b) => a + b, 0) : null;
  };
  let days = 0;
  let value = 0;
  for (; days < 7; days++) {
    const v = dayTotal(addDays(endDate, -days));
    if (v == null) break;
    value += v;
  }
  if (days === 0) return { kind: 'cumulative', days: 0, value: cumulativeViews(ds, platformIds), change: null, prev: null };
  if (days < 7) return { kind: 'window', days, value, change: null, prev: null };
  let prev = 0;
  for (let i = 7; i < 14; i++) {
    const v = dayTotal(addDays(endDate, -i));
    if (v == null) { prev = null; break; }
    prev += v;
  }
  return { kind: 'window', days: 7, value, change: change(value, prev), prev };
}

// 추적 중인 게시글(최근 90일)의 지금 조회수 합. 조회수를 아는 글이 없으면 null.
export function cumulativeViews(ds, platformIds) {
  const values = ds.posts
    .filter((p) => platformIds.includes(p.platform))
    .map((p) => currentPostValues(p).views)
    .filter((v) => v != null);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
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
    // endDate 는 가장 최근 수집일이라, 그 뒤에 받은 시간 기록이 있으면 그것이 지금 값이다.
    const followers = currentFollowers(ds, p.id, endDate);
    return {
      platform: p.id,
      name: p.name,
      followers,
      followersChange: change(followers, followersOn(ds, p.id, addDays(endDate, -7))),
      views: viewsFigure(ds, [p.id], endDate),
      cumulativeViews: cumulativeViews(ds, [p.id]),
    };
  });

  return {
    endDate,
    daysCollected: ds.dates.length,
    total: {
      followers: sumAll(rows.map((r) => r.followers)),
      followersChange: sumAll(rows.map((r) => r.followersChange)),
      views: viewsFigure(ds, active.map((p) => p.id), endDate),
      cumulativeViews: cumulativeViews(ds, active.map((p) => p.id)),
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
      const now = currentPostValues(p);
      return {
        id: p.id,
        platform: p.platform,
        title: p.title,
        url: p.url,
        format: p.format,
        publishedAt: p.published_at,
        views: now.views,
        likes: now.likes,
        comments: now.comments,
        shares: now.shares,
        saves: now.saves,
        reach: now.reach,
        avgWatchMs: now.avgWatchMs,
        updatedAt: now.at,
        firstDay: p.firstDay,
        // 하루 증가량은 하루 기록끼리 비교한다(매일 아침 기준).
        viewsChange: change(latest?.views ?? null, prev?.views ?? null),
        multiple: postMultiple(ds, p),
      };
    })
    .sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

// 게시 후 24시간 조회수 순. 그 기록이 없는 글(아직 24시간 전이거나 30일 지나 지워진 글)은 뒤에 최신순으로.
export function sortByFirstDay(ranked) {
  return [...ranked].sort((a, b) =>
    (b.firstDay?.views ?? -1) - (a.firstDay?.views ?? -1) || Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// 평소 대비 배율: 이 글의 최신 조회수 ÷ 같은 플랫폼 다른 글들의 평균.
// 공정하게 비교하려고 먼저 "올린 지 같은 날수일 때"의 조회수끼리 비교한다(basis 'same-age').
// 그런 글이 MIN_PEERS 개보다 적으면, 이 글보다 오래 올라가 있던 글들의 현재 조회수 평균과 비교한다
// (basis 'older', 새 글에 불리한 비교). 그것도 모자라면 null.
// 유튜브는 보여 주지 않는다. 유튜브 정책 안내서가 "평균이나 비율로 만든 점수"를 금지 예로 든다.
export const NO_MULTIPLE_PLATFORMS = ['youtube'];

export function postMultiple(ds, post) {
  if (NO_MULTIPLE_PLATFORMS.includes(post.platform)) return null;
  const latest = latestSnapshot(post);
  if (latest?.views == null) return null;
  const age = daysBetween(publishedDay(post), latest.date);
  const peers = ds.posts.filter((q) => q.platform === post.platform && q.id !== post.id);

  const sameAge = peers
    .map((q) => q.daily.get(addDays(publishedDay(q), age))?.views)
    .filter((v) => v != null);
  let basis = 'same-age';
  let values = sameAge;
  if (sameAge.length < MIN_PEERS) {
    basis = 'older';
    values = peers
      .map((q) => latestSnapshot(q))
      .filter((l, i) => l?.views != null && daysBetween(publishedDay(peers[i]), l.date) >= age)
      .map((l) => l.views);
    if (values.length < MIN_PEERS) return null;
  }
  const average = mean(values);
  if (!average) return null;
  return { value: latest.views / average, basis, age, peers: values.length, average };
}

// 게시글 성장 곡선: 게시 후 날수별 누적 조회수.
export function growthCurve(post) {
  const start = publishedDay(post);
  return [...post.daily.keys()].sort()
    .map((date) => ({ date, age: daysBetween(start, date), views: post.daily.get(date).views ?? null }))
    .filter((p) => p.age >= 0);
}

// 추이 그래프 자료. unit 'day' 는 최근 30일, 'week' 는 최근 12주(월요일 시작, 이번 주는 진행 중).
// 주별 조회수는 그 주의 하루 조회수 합(빠진 날이 있으면 null), 주별 팔로워는 그 주 마지막 기록.
export function trendSeries(ds, platformId, endDate, unit) {
  if (unit === 'day') {
    const dates = Array.from({ length: 30 }, (_, i) => addDays(endDate, i - 29));
    return dates.map((date) => ({
      key: date,
      views: dailyViews(ds, platformId, date),
      followers: followersOn(ds, platformId, date),
      partial: false,
    }));
  }
  const weekday = (new Date(`${endDate}T00:00:00Z`).getUTCDay() + 6) % 7; // 월요일 0
  const thisWeek = addDays(endDate, -weekday);
  return Array.from({ length: 12 }, (_, i) => addDays(thisWeek, (i - 11) * 7)).map((start) => {
    const days = Array.from({ length: 7 }, (_, d) => addDays(start, d)).filter((d) => d <= endDate);
    const views = days.map((d) => dailyViews(ds, platformId, d));
    const followers = days.map((d) => followersOn(ds, platformId, d)).filter((v) => v != null).at(-1) ?? null;
    return {
      key: start,
      views: views.every((v) => v != null) ? views.reduce((a, b) => a + b, 0) : null,
      followers,
      partial: days.length < 7,
    };
  });
}

// 게시 후 시간별 누적 조회수. 수집 시각을 "게시 후 몇 시간째"로 묶고, 같은 시간에 여러 번 받았으면 마지막 값을 쓴다.
// rows: 이 게시글의 post_hourly 줄 [{ captured_at, views }].
export function hourlyCurve(post, rows) {
  const start = Date.parse(post.published_at);
  const byHour = new Map();
  for (const r of rows) {
    if (r.views == null) continue;
    const hour = Math.floor((Date.parse(r.captured_at) - start) / 3_600_000);
    if (hour < 0) continue;
    const seen = byHour.get(hour);
    if (!seen || r.captured_at > seen.at) byHour.set(hour, { hour, at: r.captured_at, views: r.views });
  }
  return [...byHour.values()].sort((a, b) => a.hour - b.hour);
}
