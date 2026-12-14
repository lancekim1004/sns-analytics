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

function groupBy(rows, keyOf) {
  const out = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(r);
  }
  return out;
}

function latestSnapshot(post, onOrBefore = '9999-12-31') {
  const date = [...post.daily.keys()].filter((d) => d <= onOrBefore).sort().at(-1);
  return date ? { date, ...post.daily.get(date) } : null;
}

// 조회 결과를 날짜로 찾기 쉬운 모양으로 바꾼다.
// post_hourly 는 게시글마다 가장 최근 시간 기록 하나만, accountHourlyRows 는 최근 것부터 받는다.
// firstDayRows 는 게시 후 24시간 무렵에 받은 조회수(post_first_day 보기, 최근 30일 글만).
// recentHourlyRows 는 최근 며칠의 시간 기록 [{ post_id, captured_at, views }](흐름 판단용),
// trafficRows 는 유튜브 유입 경로 [{ post_id, snapshot_date, source, views }](게시글마다 가장 최근 날짜만 쓴다).
// 플랫폼에서 사라진(삭제·비공개, gone_at 있음) 글은 gonePosts 로 따로 둔다. posts 로 하는 순위·합계·비교에서 빠진다.
export function buildDataset({ accountRows, postRows, accountHourlyRows = [], firstDayRows = [], recentHourlyRows = [], trafficRows = [] }) {
  const accounts = new Map(accountRows.map((r) => [`${r.platform}|${r.snapshot_date}`, r]));
  const firstDay = new Map(firstDayRows.map((r) => [r.post_id, { views: r.views, at: r.captured_at }]));
  const hourlyByPost = groupBy(recentHourlyRows, (r) => r.post_id);
  const trafficByPost = new Map();
  for (const [postId, rows] of groupBy(trafficRows, (r) => r.post_id)) {
    const date = rows.map((r) => r.snapshot_date).sort().at(-1);
    trafficByPost.set(postId, {
      date,
      sources: rows.filter((r) => r.snapshot_date === date).map((r) => ({ source: r.source, views: r.views }))
        .sort((a, b) => b.views - a.views),
    });
  }
  const all = postRows.map((p) => ({
    ...p,
    daily: new Map((p.post_daily ?? []).map((d) => [d.snapshot_date, d])),
    latestHourly: p.post_hourly?.[0] ?? null,
    firstDay: firstDay.get(p.id) ?? null,
    recentHourly: hourlyByPost.get(p.id) ?? [],
    traffic: trafficByPost.get(p.id) ?? null,
  }));
  const posts = all.filter((p) => !p.gone_at);
  const gonePosts = all.filter((p) => p.gone_at);
  const dates = [...new Set(accountRows.map((r) => r.snapshot_date))].sort();
  const latestAccountHourly = new Map();
  for (const r of accountHourlyRows) {
    const seen = latestAccountHourly.get(r.platform);
    if (!seen || r.captured_at > seen.captured_at) latestAccountHourly.set(r.platform, r);
  }
  return { accounts, posts, gonePosts, dates, latestAccountHourly };
}

// 지금 보여 줄 게시글 수치: 마지막 하루 기록과 마지막 시간 기록 중 더 최근 것.
// 올린 지 7일 안의 글은 매시간 새로 받으니 보통 시간 기록이 더 최근이다.
// 저장·도달·평균 시청 시간은 인스타그램만 있고, 다른 플랫폼은 null.
export function currentPostValues(post) {
  const daily = latestSnapshot(post);
  const hourly = post.latestHourly;
  const dailyAt = daily && (daily.collected_at ?? `${daily.date}T00:00:00+09:00`);
  const hourlyNewer = hourly && (!daily || Date.parse(hourly.captured_at) >= Date.parse(dailyAt));
  const [newer, older] = hourlyNewer ? [hourly, daily] : [daily, hourly];
  // 유튜브 분석 숫자처럼 하루 수집에만 있는 값은 더 최근 기록에 비어 있어서, 그때만 다른 기록에서 가져온다.
  // 메타가 가끔 몇 시간 동안 인사이트를 0으로 준다. 이전 기록에 값이 있는데 0이면 받지 못한 값으로 본다.
  const pick = (key) => {
    const v = newer?.[key] ?? null;
    const o = older?.[key] ?? null;
    if (v == null || (Number(v) === 0 && Number(o) > 0)) return o;
    return v;
  };
  return {
    views: pick('views'),
    likes: pick('likes'),
    comments: pick('comments'),
    shares: pick('shares'),
    saves: pick('saves'),
    reach: pick('reach'),
    avgWatchMs: pick('avg_watch_ms'),
    follows: pick('follows'),
    profileVisits: pick('profile_visits'),
    skipRate: pick('skip_rate'),
    avgViewPct: pick('avg_view_pct'),
    at: hourlyNewer ? hourly.captured_at : daily?.collected_at ?? null,
  };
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

// 게시글 한 개의 화면용 수치. 순위와 상세 화면이 같이 쓴다.
export function postRow(ds, p, now = Date.now()) {
  const latestDate = [...p.daily.keys()].sort().at(-1);
  const latest = latestDate ? p.daily.get(latestDate) : null;
  const prev = latestDate ? p.daily.get(addDays(latestDate, -1)) : null;
  const cur = currentPostValues(p);
  return {
    id: p.id,
    platform: p.platform,
    title: p.title,
    url: p.url,
    format: p.format,
    publishedAt: p.published_at,
    goneAt: p.gone_at ?? null,
    purgeAt: p.gone_at && p.platform === 'youtube' ? purgeAt(p.gone_at) : null,
    views: cur.views,
    likes: cur.likes,
    comments: cur.comments,
    shares: cur.shares,
    saves: cur.saves,
    reach: cur.reach,
    avgWatchMs: cur.avgWatchMs,
    follows: cur.follows,
    profileVisits: cur.profileVisits,
    skipRate: cur.skipRate,
    avgViewPct: cur.avgViewPct,
    traffic: p.traffic,
    // 삭제된 글에는 흐름을 매기지 않는다. 다시 올린 글은 자기 기록만으로 판단한다.
    signal: p.gone_at ? null : postSignal(p, p.recentHourly, now),
    updatedAt: cur.at,
    firstDay: p.firstDay,
    // 하루 증가량은 하루 기록끼리 비교한다(매일 아침 기준).
    viewsChange: change(latest?.views ?? null, prev?.views ?? null),
    multiple: p.gone_at ? null : postMultiple(ds, p),
  };
}

// 통합 게시글 순위: 최근 windowDays 일 안에 올린 게시글을 최신 조회수 순으로. 사라진 글은 빠진다.
export function rankPosts(ds, windowDays, now = Date.now()) {
  const since = now - windowDays * DAY_MS;
  return ds.posts
    .filter((p) => Date.parse(p.published_at) >= since)
    .map((p) => postRow(ds, p, now))
    .sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

// 사라진 유튜브 영상 기록을 지우는 때: 사라진 뒤 30일이 지난 다음의 첫 정리 실행(매일 20:35 UTC).
// 정리는 DB 예약 작업 private.purge_gone_youtube 가 하고, 알림 함수(notify/rules.ts purgeAt)도 같은 계산을 쓴다.
const PURGE_DAYS = 30;
const PURGE_UTC_MS = (20 * 60 + 35) * 60_000;
export function purgeAt(goneAt) {
  const due = Date.parse(goneAt) + PURGE_DAYS * DAY_MS;
  const run = Math.floor(due / DAY_MS) * DAY_MS + PURGE_UTC_MS;
  return new Date(run > due ? run : run + DAY_MS).toISOString();
}

// 사라진 글과 다시 올린 글의 짝. 직접 연결한 것(사라진 글의 reuploaded_as)이 먼저이고,
// 없으면 같은 플랫폼에서 제목이 같은 글 가운데 가장 최근 것.
// 다시 올린 영상과 예전 영상을 게시 후 같은 시점끼리 나란히 보여 줄 때 쓴다(계산하지 않은 조회수 그대로).
const titleKey = (t) => (t ?? '').replace(/\s+/g, ' ').trim();
export function twinOf(ds, post) {
  const linked = post.gone_at
    ? ds.posts.find((q) => q.id === post.reuploaded_as)
    : ds.gonePosts.find((q) => q.reuploaded_as === post.id);
  if (linked) return linked;
  const key = titleKey(post.title);
  if (!key) return null;
  const pool = post.gone_at ? ds.posts : ds.gonePosts;
  return pool
    .filter((q) => q.platform === post.platform && q.id !== post.id && titleKey(q.title) === key)
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0] ?? null;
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
  let seen = 0;
  return [...post.daily.keys()].sort()
    .map((date) => {
      const v = post.daily.get(date).views ?? null;
      // 시간별 곡선과 같이, 값이 있던 글이 0으로 나온 날은 받지 못한 날로 본다.
      const views = v === 0 && seen > 0 ? null : v;
      seen = Math.max(seen, views ?? 0);
      return { date, age: daysBetween(start, date), views };
    })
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
  // 누적 조회수가 있던 글이 0으로 나온 기록은 플랫폼이 값을 주지 못한 것이라 뺀다(기록 자체는 그대로 둔다).
  let seen = 0;
  return [...byHour.values()].sort((a, b) => a.hour - b.hour).filter((p) => {
    if (p.views === 0 && seen > 0) return false;
    seen = Math.max(seen, p.views);
    return true;
  });
}

// ---------- 흐름: 알고리즘이 계속 보여 주는지 ----------
// 인스타그램·쓰레드는 유입 경로를 주지 않아서, 첫날 이후에도 조회가 계속 늘면 추천으로 퍼지는 것으로 본다(추정).
// 유튜브는 이 판단 말을 붙이지 않고 같은 숫자(최근 증가, 멈췄다가 다시 오른 때)만 보여 준다(화면 쪽에서 처리).
export const FLOW = {
  EARLY_HOURS: 24, // 이보다 어린 글은 판단하지 않는다
  RECENT_HOURS: 6, // "계속 퍼지는 중"을 보는 최근 시간
  STALL_HOURS: 12, // 이만큼 거의 그대로면 멈춤(밤사이 잠깐 쉬는 것과 구분하려고 길게)
  REBOUND_HOURS: 6, // 멈춘 뒤 이 시간 안에 다시 오르면 "다시 오름"
  REBOUND_FRESH_HOURS: 24, // 다시 오른 지 이 시간 안이면 지금 상태로 보여 준다
  HOURLY_HOURS: 7 * 24 + 6, // 시간 기록이 쌓이는 동안(올린 지 7일, 여유 6시간)
};
const movingMin = (total) => Math.max(5, Math.ceil(total * 0.03));
const reboundMin = (total) => Math.max(10, Math.ceil(total * 0.05));
const STILL = 1; // 이만큼 이하로 늘면 "그대로"

// points: [{ t, views, at }] (t 오름차순, 시간 또는 일). 마지막 "멈춤 → 다시 오름"을 찾는다.
export function findRebound(points, stall, within) {
  let found = null;
  let i = 0;
  while (i < points.length) {
    let j = i;
    while (j + 1 < points.length && points[j + 1].views - points[i].views <= STILL) j++;
    if (points[j].t - points[i].t >= stall) {
      let k = j;
      while (k + 1 < points.length && points[k + 1].t - points[j].t <= within) k++;
      const gain = points[k].views - points[j].views;
      if (k > j && gain >= reboundMin(points[j].views)) {
        found = { stall: points[j].t - points[i].t, from: points[i], to: points[j], end: points[k], gain };
      }
    }
    i = j + 1;
  }
  return found;
}

// 마지막 기록과 span 전(없으면 가장 오래된) 기록 사이 증가량.
function gainOver(points, span) {
  const last = points.at(-1);
  const base = [...points].reverse().find((p) => p.t <= last.t - span) ?? points[0];
  return { gain: last.views - base.views, span: last.t - base.t };
}

// state: early(하루 전) | spreading(계속 퍼지는 중) | stalled(멈춤) | rebound(멈췄다가 다시 오르는 중) | unknown(기록 부족)
// unit: 'hour'(시간 기록으로 판단) | 'day'(하루 기록으로 판단). rebound: 찾은 마지막 "다시 오름"(지금 상태와 별개로).
export function postSignal(post, hourlyRows, now = Date.now()) {
  const ageHours = (now - Date.parse(post.published_at)) / 3_600_000;
  const curve = hourlyCurve(post, hourlyRows).map((p) => ({ t: p.hour, views: p.views, at: p.at }));
  const base = { ageHours, total: null, recent: null, rebound: null };
  if (ageHours <= FLOW.HOURLY_HOURS && curve.length) {
    const total = curve.at(-1).views;
    const out = { ...base, unit: 'hour', total };
    if (curve.length >= 2) out.recent = gainOver(curve, FLOW.RECENT_HOURS);
    if (ageHours < FLOW.EARLY_HOURS) return { ...out, state: 'early' };
    out.rebound = findRebound(curve, FLOW.STALL_HOURS, FLOW.REBOUND_HOURS);
    if (out.rebound && now - Date.parse(out.rebound.end.at) <= FLOW.REBOUND_FRESH_HOURS * 3_600_000) return { ...out, state: 'rebound' };
    if (curve.length < 2) return { ...out, state: 'unknown' };
    if (out.recent.gain >= movingMin(total) && out.recent.span >= FLOW.RECENT_HOURS / 2) return { ...out, state: 'spreading' };
    const longer = gainOver(curve, FLOW.STALL_HOURS);
    if (longer.span < FLOW.STALL_HOURS / 2) return { ...out, state: 'unknown' };
    return { ...out, recent: longer, state: longer.gain >= movingMin(total) ? 'spreading' : 'stalled' };
  }
  if (ageHours < FLOW.EARLY_HOURS) return { ...base, unit: 'hour', state: 'early' };
  const points = growthCurve(post).filter((p) => p.views != null).map((p) => ({ t: p.age, views: p.views, at: p.date }));
  if (points.length < 2) return { ...base, unit: 'day', total: points[0]?.views ?? null, state: 'unknown' };
  const total = points.at(-1).views;
  const out = { ...base, unit: 'day', total, recent: gainOver(points, 1), rebound: findRebound(points, 2, 1) };
  if (out.rebound && out.rebound.end === points.at(-1)) return { ...out, state: 'rebound' };
  return { ...out, state: out.recent.gain >= movingMin(total) ? 'spreading' : 'stalled' };
}
