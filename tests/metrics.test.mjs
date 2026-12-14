import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, buildDataset, collectionHealth, cumulativeViews, dailyViews, findRebound, growthCurve, hourlyCurve, postMultiple, postRow, postSignal, purgeAt, rankPosts, sortByFirstDay, summarize, trendSeries, twinOf } from '../docs/metrics.js';

const NOW = Date.parse('2026-12-20T00:30:00Z'); // 한국 시간 12월 20일 09:30
const dates = (from, n) => Array.from({ length: n }, (_, i) => addDays(from, i));

function youtubeDataset(days, { skip = [] } = {}) {
  const accountRows = [];
  const daily = [];
  days.forEach((date, i) => {
    if (skip.includes(date)) return;
    accountRows.push({ platform: 'youtube', snapshot_date: date, followers: 100 + i, total_views: null, views_day: null, collected_at: `${addDays(date, -1)}T21:00:00Z` });
    daily.push({ snapshot_date: date, views: 10 * (i + 1), likes: i, comments: 0, shares: null });
  });
  return buildDataset({
    accountRows,
    postRows: [{ id: 1, platform: 'youtube', title: 'a', url: 'u', format: 'video', published_at: '2026-11-01T00:00:00Z', post_daily: daily }],
  });
}

test('유튜브 하루 조회수는 게시글별 전날 대비 증가분의 합', () => {
  const ds = youtubeDataset(dates('2026-12-06', 15));
  assert.equal(dailyViews(ds, 'youtube', '2026-12-20'), 10);
});

test('수집이 빠진 날과 그 다음날은 추정하지 않고 비운다', () => {
  const ds = youtubeDataset(dates('2026-12-06', 15), { skip: ['2026-12-15'] });
  assert.equal(dailyViews(ds, 'youtube', '2026-12-15'), null);
  assert.equal(dailyViews(ds, 'youtube', '2026-12-16'), null);
  const s = summarize(ds, NOW);
  assert.deepEqual(s.total.views, { kind: 'window', days: 4, value: 40, change: null, prev: null }, '빈 날 뒤로 계산되는 날만 합친다');
  assert.equal(s.total.followersChange, 7, '팔로워는 7일 전 기록이 있으면 비교');
});

test('14일 넘게 쌓이면 지난주 대비 조회수 비교가 나온다', () => {
  const ds = youtubeDataset(dates('2026-12-06', 15));
  const s = summarize(ds, NOW);
  assert.equal(s.endDate, '2026-12-20');
  assert.equal(s.total.views.kind, 'window');
  assert.equal(s.total.views.days, 7);
  assert.equal(s.total.views.value, 70);
  assert.equal(s.total.views.change, 0);
  assert.equal(s.total.followers, 114);
});

test('첫날에는 비교 값이 모두 비어 있다', () => {
  const s = summarize(youtubeDataset(['2026-12-20']), NOW);
  assert.equal(s.total.followers, 100);
  assert.equal(s.total.followersChange, null);
  assert.deepEqual(s.total.views, { kind: 'cumulative', days: 0, value: 10, change: null, prev: null }, '첫날은 누적 조회수');
});

test('조회수 카드는 계산되는 날만큼 최근 n일로 보여 준다', () => {
  const s = summarize(youtubeDataset(dates('2026-12-18', 3)), NOW);
  assert.deepEqual(s.total.views, { kind: 'window', days: 2, value: 20, change: null, prev: null });
});

test('합계 조회수 카드는 모든 플랫폼의 하루 조회수가 있어야 n일 합계가 되고, 아니면 누적', () => {
  const ds = buildDataset({
    accountRows: [
      { platform: 'youtube', snapshot_date: '2026-12-20', followers: 5, views_day: null, collected_at: '2026-12-19T21:00:00Z' },
      { platform: 'instagram', snapshot_date: '2026-12-20', followers: 0, views_day: 125, collected_at: '2026-12-19T21:05:00Z' },
    ],
    postRows: [
      { id: 1, platform: 'youtube', published_at: '2026-12-01T00:00:00Z', post_daily: [{ snapshot_date: '2026-12-20', views: 40 }] },
      { id: 2, platform: 'instagram', published_at: '2026-12-19T00:00:00Z', post_daily: [{ snapshot_date: '2026-12-20', views: 109 }] },
    ],
  });
  const s = summarize(ds, NOW);
  assert.deepEqual(s.total.views, { kind: 'cumulative', days: 0, value: 149, change: null, prev: null });
  const ig = s.rows.find((r) => r.platform === 'instagram');
  assert.deepEqual(ig.views, { kind: 'window', days: 1, value: 125, change: null, prev: null });
  assert.deepEqual(s.rows.map((r) => [r.platform, r.cumulativeViews]), [['youtube', 40], ['instagram', 109]], '플랫폼별 누적 조회는 하루 조회수가 있어도 게시글 합계');
});

test('플랫폼이 하루 조회수를 주면 그 값을 쓴다', () => {
  const ds = buildDataset({
    accountRows: [{ platform: 'threads', snapshot_date: '2026-12-20', followers: 5, views_day: 42, collected_at: '2026-12-19T21:10:00Z' }],
    postRows: [],
  });
  assert.equal(dailyViews(ds, 'threads', '2026-12-20'), 42);
});

test('수집 상태 판정', () => {
  const runs = [
    { platform: 'youtube', status: 'success', started_at: '2026-12-19T21:00:00Z', finished_at: '2026-12-19T21:00:05Z' },
    { platform: 'instagram', status: 'success', started_at: '2026-12-18T21:00:00Z', finished_at: '2026-12-18T21:00:05Z' },
    { platform: 'instagram', status: 'failed', started_at: '2026-12-19T21:05:00Z', finished_at: '2026-12-19T21:05:05Z', error: 'token' },
  ];
  const h = Object.fromEntries(collectionHealth(runs, NOW).map((x) => [x.platform, x]));
  assert.equal(h.youtube.state, 'ok');
  assert.equal(h.instagram.state, 'failed');
  assert.equal(h.instagram.error, 'token');
  assert.equal(h.instagram.lastSuccessAt, '2026-12-18T21:00:05Z');
  assert.equal(h.threads.state, 'none');
});

test('끝 기록 없이 10분 넘은 실행은 실패, 26시간 넘게 성공이 없으면 경고', () => {
  const stuck = collectionHealth([
    { platform: 'youtube', status: 'success', started_at: '2026-12-19T21:00:00Z', finished_at: '2026-12-19T21:00:05Z' },
    { platform: 'youtube', status: 'running', started_at: '2026-12-20T00:00:00Z', finished_at: null },
  ], NOW)[0];
  assert.equal(stuck.state, 'failed');
  const old = collectionHealth([
    { platform: 'youtube', status: 'success', started_at: '2026-12-18T20:00:00Z', finished_at: '2026-12-18T20:00:05Z' },
  ], NOW)[0];
  assert.equal(old.state, 'stale');
});

test('게시글 순위는 기간 안 게시글을 최신 조회수 순으로', () => {
  const ds = buildDataset({
    accountRows: [],
    postRows: [
      { id: 1, platform: 'youtube', published_at: '2026-12-18T00:00:00Z', post_daily: [{ snapshot_date: '2026-12-19', views: 50 }, { snapshot_date: '2026-12-20', views: 80 }] },
      { id: 2, platform: 'threads', published_at: '2026-12-19T00:00:00Z', post_daily: [{ snapshot_date: '2026-12-20', views: 300 }] },
      { id: 3, platform: 'youtube', published_at: '2026-10-01T00:00:00Z', post_daily: [{ snapshot_date: '2026-12-20', views: 9999 }] },
    ],
  });
  const ranked = rankPosts(ds, 7, NOW);
  assert.deepEqual(ranked.map((p) => p.id), [2, 1]);
  assert.equal(ranked[1].viewsChange, 30);
  assert.equal(ranked[0].viewsChange, null);
});

// 게시한 지 age 일째 조회수가 views 인 글을 만든다.
const post = (id, published, snaps, platform = 'instagram') => ({
  id, platform, published_at: `${published}T03:00:00Z`,
  post_daily: Object.entries(snaps).map(([age, views]) => ({ snapshot_date: addDays(published, Number(age)), views })),
});

test('평소 대비 배율은 올린 지 같은 날수일 때의 평균과 비교한다', () => {
  const ds = buildDataset({ accountRows: [], postRows: [
    post(1, '2026-12-10', { 2: 300 }),
    post(2, '2026-12-01', { 2: 100, 5: 150 }),
    post(3, '2026-12-02', { 2: 50, 5: 80 }),
    post(4, '2026-12-03', { 2: 150 }),
    post(9, '2026-12-03', { 2: 9999 }, 'youtube'),
  ] });
  const m = postMultiple(ds, ds.posts[0]);
  assert.equal(m.basis, 'same-age');
  assert.equal(m.age, 2);
  assert.equal(m.peers, 3);
  assert.equal(m.average, 100);
  assert.equal(m.value, 3);
});

test('유튜브 글에는 평소 대비 배율을 매기지 않는다', () => {
  const ds = buildDataset({ accountRows: [], postRows: [
    post(1, '2026-12-10', { 2: 300 }, 'youtube'),
    post(2, '2026-12-01', { 2: 100 }, 'youtube'),
    post(3, '2026-12-02', { 2: 50 }, 'youtube'),
    post(4, '2026-12-03', { 2: 150 }, 'youtube'),
  ] });
  assert.equal(postMultiple(ds, ds.posts[0]), null);
  assert.equal(rankPosts(ds, 90, NOW).every((p) => p.multiple === null), true);
});

test('같은 날수 비교 대상이 모자라면 더 오래된 글들의 현재 평균과 비교하고, 그것도 모자라면 비운다', () => {
  const ds = buildDataset({ accountRows: [], postRows: [
    post(1, '2026-12-19', { 1: 60 }),
    post(2, '2026-12-01', { 19: 100 }),
    post(3, '2026-12-05', { 15: 200 }),
    post(4, '2026-12-08', { 12: 300 }),
  ] });
  const m = postMultiple(ds, ds.posts[0]);
  assert.equal(m.basis, 'older');
  assert.equal(m.average, 200);
  assert.equal(m.value, 0.3);
  const few = buildDataset({ accountRows: [], postRows: [post(1, '2026-12-19', { 1: 60 }), post(2, '2026-12-01', { 19: 100 })] });
  assert.equal(postMultiple(few, few.posts[0]), null);
  assert.equal(rankPosts(few, 90, NOW)[0].multiple, null);
});

test('성장 곡선은 게시 후 날수별 누적 조회수', () => {
  const ds = buildDataset({ accountRows: [], postRows: [post(1, '2026-12-17', { 1: 10, 0: 2, 3: 40 })] });
  assert.deepEqual(growthCurve(ds.posts[0]).map((p) => [p.age, p.views]), [[0, 2], [1, 10], [3, 40]]);
});

test('주별 추이는 월요일부터 묶고, 빠진 날이 있는 주의 조회수는 비운다', () => {
  const ds = youtubeDataset(dates('2026-12-06', 15));
  const weeks = trendSeries(ds, 'youtube', '2026-12-20', 'week');
  assert.equal(weeks.length, 12);
  const [w2, w1, w0] = weeks.slice(-3);
  assert.equal(w0.key, '2026-12-14');
  assert.equal(w0.views, 70, '12/14~12/20 하루 조회수 합');
  assert.equal(w0.followers, 114, '그 주 마지막 팔로워');
  assert.equal(w0.partial, false);
  assert.equal(w1.views, 70, '12/7~12/13');
  assert.equal(w2.views, null, '11/30~12/6 은 기록 첫날(12/6)의 하루 조회수를 몰라 비움');
  const days = trendSeries(ds, 'youtube', '2026-12-20', 'day');
  assert.equal(days.length, 30);
  assert.equal(days.at(-1).views, 10);
  assert.equal(days.at(-1).followers, 114);
});

test('게시글 수치와 팔로워는 하루 기록보다 나중에 받은 시간 기록이 있으면 그 값을 쓴다', () => {
  const accountRows = [{ platform: 'youtube', snapshot_date: '2026-12-20', followers: 100, total_views: null, views_day: null, collected_at: '2026-12-19T21:00:00Z' }];
  const post = (id, hourlyAt) => ({
    id, platform: 'youtube', title: 't', url: 'u', format: 'video', published_at: '2026-12-18T00:00:00Z',
    post_daily: [{ snapshot_date: '2026-12-19', views: 50, likes: 1, comments: 0, shares: null, collected_at: '2026-12-18T21:00:00Z' },
      { snapshot_date: '2026-12-20', views: 80, likes: 2, comments: 0, shares: null, collected_at: '2026-12-19T21:00:00Z' }],
    post_hourly: [{ captured_at: hourlyAt, views: 120, likes: 3, comments: 1, shares: null }],
  });
  const fresh = buildDataset({
    accountRows,
    postRows: [post(1, '2026-12-20T00:00:00Z')],
    accountHourlyRows: [{ platform: 'youtube', captured_at: '2026-12-20T00:00:00Z', followers: 104, total_views: null }],
  });
  const [p] = rankPosts(fresh, 7, NOW);
  assert.deepEqual([p.views, p.likes, p.comments, p.updatedAt], [120, 3, 1, '2026-12-20T00:00:00Z']);
  assert.equal(p.viewsChange, 30, '하루 증가량은 하루 기록끼리');
  assert.equal(summarize(fresh, NOW).rows[0].followers, 104);

  const stale = buildDataset({
    accountRows,
    postRows: [post(1, '2026-12-19T03:00:00Z')],
    accountHourlyRows: [{ platform: 'youtube', captured_at: '2026-12-19T03:00:00Z', followers: 90, total_views: null }],
  });
  assert.equal(rankPosts(stale, 7, NOW)[0].views, 80, '오래된 시간 기록보다 아침 하루 기록이 최근');
  assert.equal(summarize(stale, NOW).rows[0].followers, 100);
});

test('시간별 곡선은 게시 후 몇 시간째로 묶고 같은 시간에는 마지막 값을 쓴다', () => {
  const post = { published_at: '2026-12-20T00:40:00Z' };
  const rows = [
    { captured_at: '2026-12-20T00:30:00Z', views: 0 },
    { captured_at: '2026-12-20T01:00:00Z', views: 5 },
    { captured_at: '2026-12-20T01:20:00Z', views: 9 },
    { captured_at: '2026-12-20T02:00:00Z', views: null },
    { captured_at: '2026-12-20T03:00:00Z', views: 30 },
  ];
  assert.deepEqual(hourlyCurve(post, rows), [
    { hour: 0, at: '2026-12-20T01:20:00Z', views: 9 },
    { hour: 2, at: '2026-12-20T03:00:00Z', views: 30 },
  ]);
});

test('게시 후 24시간 순: 받은 값 그대로 정렬하고, 기록이 없는 글은 뒤에 최신순', () => {
  const post = (id, publishedAt) => ({ id, platform: 'instagram', title: String(id), url: 'u', format: 'reel', published_at: publishedAt, post_daily: [] });
  const ds = buildDataset({
    accountRows: [],
    postRows: [post(1, '2026-12-15T00:00:00Z'), post(2, '2026-12-16T00:00:00Z'), post(3, '2026-12-19T12:00:00Z'), post(4, '2026-12-18T00:00:00Z')],
    firstDayRows: [
      { post_id: 1, captured_at: '2026-12-16T00:05:00Z', views: 50 },
      { post_id: 2, captured_at: '2026-12-17T00:10:00Z', views: 300 },
    ],
  });
  const ranked = sortByFirstDay(rankPosts(ds, 30, NOW));
  assert.deepEqual(ranked.map((p) => p.id), [2, 1, 3, 4]);
  assert.deepEqual(ranked[0].firstDay, { views: 300, at: '2026-12-17T00:10:00Z' }, '기록한 시각을 함께 넘긴다');
  assert.equal(ranked[2].firstDay, null);
});

test('인스타그램 저장·도달·평균 시청 시간은 가장 최근 기록의 값', () => {
  const ds = buildDataset({
    accountRows: [],
    postRows: [{
      id: 1, platform: 'instagram', title: 'r', url: 'u', format: 'reel', published_at: '2026-12-19T00:00:00Z',
      post_daily: [{ snapshot_date: '2026-12-19', views: 10, likes: 1, comments: 0, shares: 0, saves: 1, reach: 9, avg_watch_ms: 3000, collected_at: '2026-12-18T21:05:00Z' }],
      post_hourly: [{ captured_at: '2026-12-19T23:05:00Z', views: 40, likes: 2, comments: 0, shares: 1, saves: 3, reach: 35, avg_watch_ms: 4200 }],
    }],
  });
  const [p] = rankPosts(ds, 7, NOW);
  assert.deepEqual([p.views, p.saves, p.reach, p.avgWatchMs], [40, 3, 35, 4200]);
});

// ---------- 흐름 ----------
const H = 3_600_000;
// 게시 시각과 "게시 후 h시간째 누적 조회수" 목록으로 글과 시간 기록을 만든다.
function flowPost(hoursAgo, viewsByHour, platform = 'instagram') {
  const published = NOW - hoursAgo * H;
  const post = { id: 9, platform, published_at: new Date(published).toISOString(), daily: new Map() };
  const rows = viewsByHour.map((views, h) => ({ captured_at: new Date(published + (h + 0.5) * H).toISOString(), views }));
  return { post, rows };
}
const flat = (n, v) => Array(n).fill(v);
const ramp = (n, from, step) => Array.from({ length: n }, (_, i) => from + i * step);

test('흐름: 올린 지 하루가 안 되면 판단하지 않는다', () => {
  const { post, rows } = flowPost(10, ramp(10, 0, 30));
  const s = postSignal(post, rows, NOW);
  assert.equal(s.state, 'early');
  assert.deepEqual(s.recent, { gain: 180, span: 6 }, '근거 숫자는 그래도 보여 준다');
});

test('흐름: 하루가 지나도 최근 6시간에 전체의 3% 넘게 늘면 계속 퍼지는 중', () => {
  const { post, rows } = flowPost(30, ramp(30, 0, 10));
  const s = postSignal(post, rows, NOW);
  assert.equal(s.state, 'spreading');
  assert.deepEqual([s.total, s.recent.gain, s.unit], [290, 60, 'hour']);
});

test('흐름: 하루가 지나 최근 12시간 거의 그대로면 초기 노출에서 멈춤', () => {
  const { post, rows } = flowPost(36, [...ramp(20, 0, 20), ...flat(16, 380)]);
  const s = postSignal(post, rows, NOW);
  assert.equal(s.state, 'stalled');
  assert.deepEqual(s.recent, { gain: 0, span: 12 });
});

test('흐름: 12시간 넘게 그대로였다가 6시간 안에 다시 오르면 다시 오르는 중, 멈춘 길이와 오른 양을 준다', () => {
  const { post, rows } = flowPost(40, [...ramp(10, 0, 20), ...flat(14, 180), 200, 230, 260, ...flat(13, 260)]);
  const s = postSignal(post, rows, NOW);
  assert.equal(s.state, 'rebound');
  assert.deepEqual([s.rebound.stall, s.rebound.gain], [14, 80]);
  assert.equal(s.rebound.to.t, 23, '멈춤이 끝난(다시 오르기 직전) 시간');
});

test('흐름: 밤사이 몇 시간 쉬었다 오르는 것은 다시 오름으로 보지 않는다', () => {
  const points = [...ramp(10, 0, 20), ...flat(8, 180), ...ramp(10, 200, 20)].map((views, t) => ({ t, views, at: '' }));
  assert.equal(findRebound(points, 12, 6), null);
});

test('흐름: 올린 지 7일 지난 글은 하루 기록으로 판단한다', () => {
  const daily = (vals) => new Map(vals.map((views, i) => [addDays('2026-12-01', i), { views }]));
  const post = { id: 1, platform: 'threads', published_at: '2026-11-30T16:00:00Z' };
  assert.equal(postSignal({ ...post, daily: daily([10, 50, 80, 80, 80, 80, 81]) }, [], NOW).state, 'stalled');
  const back = postSignal({ ...post, daily: daily([10, 50, 80, 80, 80, 81, 140]) }, [], NOW);
  assert.deepEqual([back.state, back.unit, back.rebound.stall, back.rebound.gain], ['rebound', 'day', 3, 59]);
});

test('게시글 순위에 흐름과 유튜브 유입 경로(가장 최근 날짜, 많은 순)가 붙는다', () => {
  const published = new Date(NOW - 30 * H).toISOString();
  const ds = buildDataset({
    accountRows: [],
    postRows: [{ id: 5, platform: 'youtube', title: 'v', url: 'u', format: 'video', published_at: published, post_daily: [], post_hourly: [] }],
    recentHourlyRows: ramp(30, 0, 10).map((views, h) => ({ post_id: 5, captured_at: new Date(NOW - (30 - h - 0.5) * H).toISOString(), views })),
    trafficRows: [
      { post_id: 5, snapshot_date: '2026-12-18', source: 'YT_SEARCH', views: 1 },
      { post_id: 5, snapshot_date: '2026-12-19', source: 'YT_SEARCH', views: 9 },
      { post_id: 5, snapshot_date: '2026-12-19', source: 'RELATED_VIDEO', views: 40 },
    ],
  });
  const [p] = rankPosts(ds, 7, NOW);
  assert.equal(p.signal.state, 'spreading');
  assert.deepEqual(p.traffic, { date: '2026-12-19', sources: [{ source: 'RELATED_VIDEO', views: 40 }, { source: 'YT_SEARCH', views: 9 }] });
});

test('하루 수집에만 있는 값은 더 최근 시간 기록이 비어 있어도 보인다', () => {
  const ds = buildDataset({
    accountRows: [],
    postRows: [{
      id: 6, platform: 'youtube', title: 'v', url: 'u', format: 'video', published_at: '2026-12-15T00:00:00Z',
      post_daily: [{ snapshot_date: '2026-12-20', views: 100, avg_watch_ms: 184000, avg_view_pct: 12.3, collected_at: '2026-12-19T21:00:00Z' }],
      post_hourly: [{ captured_at: '2026-12-20T00:00:00Z', views: 120, avg_watch_ms: null, avg_view_pct: null }],
    }],
  });
  const [p] = rankPosts(ds, 7, NOW);
  assert.equal(p.views, 120);
  assert.equal(p.avgWatchMs, 184000);
  assert.equal(p.avgViewPct, 12.3);
});

test('사라진 글은 순위·합계에서 빠지고, 상세 수치와 같은 제목의 짝은 그대로 찾는다', () => {
  const daily = (views) => [{ snapshot_date: '2026-12-19', views, collected_at: '2026-12-18T21:00:00Z' }];
  const ds = buildDataset({
    accountRows: [],
    postRows: [
      { id: 1, platform: 'youtube', title: 'Playlist  퇴근길 ', url: 'u1', format: 'video', published_at: '2026-12-11T16:00:00Z', gone_at: '2026-12-13T06:29:00Z', post_daily: daily(138), post_hourly: [] },
      { id: 2, platform: 'youtube', title: 'Playlist 퇴근길', url: 'u2', format: 'video', published_at: '2026-12-18T10:00:00Z', gone_at: null, post_daily: daily(20), post_hourly: [] },
      { id: 3, platform: 'youtube', title: '다른 영상', url: 'u3', format: 'video', published_at: '2026-12-17T10:00:00Z', post_daily: daily(5), post_hourly: [] },
    ],
  });
  assert.deepEqual(rankPosts(ds, 30, NOW).map((p) => p.id), [2, 3]);
  assert.equal(cumulativeViews(ds, ['youtube']), 25);
  const gone = ds.gonePosts[0];
  assert.equal(postRow(ds, gone, NOW).views, 138);
  assert.equal(postRow(ds, gone, NOW).goneAt, '2026-12-13T06:29:00Z');
  assert.equal(twinOf(ds, gone).id, 2);
  assert.equal(twinOf(ds, ds.posts.find((p) => p.id === 2)).id, 1);
  assert.equal(twinOf(ds, ds.posts.find((p) => p.id === 3)), null);
});

test('직접 연결한 다시 올린 글이 제목보다 먼저 짝이 되고, 삭제된 유튜브 글에는 지울 때를 붙인다', () => {
  const daily = [{ snapshot_date: '2026-12-19', views: 1, collected_at: '2026-12-18T21:00:00Z' }];
  const ds = buildDataset({
    accountRows: [],
    postRows: [
      { id: 3, platform: 'youtube', title: '옛 제목', url: 'u', format: 'video', published_at: '2026-12-11T16:00:00Z', gone_at: '2026-12-13T12:19:39Z', reuploaded_as: 127, post_daily: daily, post_hourly: [] },
      { id: 127, platform: 'youtube', title: '새 제목 (움직임 효과)', url: 'u', format: 'video', published_at: '2026-12-13T12:52:00Z', gone_at: null, post_daily: daily, post_hourly: [] },
      { id: 9, platform: 'youtube', title: '옛 제목', url: 'u', format: 'video', published_at: '2026-12-12T12:52:00Z', gone_at: null, post_daily: daily, post_hourly: [] },
      { id: 20, platform: 'instagram', title: '릴스', url: 'u', format: 'reel', published_at: '2026-12-12T12:52:00Z', gone_at: '2026-12-13T00:00:00Z', post_daily: daily, post_hourly: [] },
    ],
  });
  const old = ds.gonePosts.find((p) => p.id === 3);
  assert.equal(twinOf(ds, old).id, 127);
  assert.equal(twinOf(ds, ds.posts.find((p) => p.id === 127)).id, 3);
  assert.equal(postRow(ds, old, NOW).purgeAt, '2027-01-12T20:35:00.000Z');
  assert.equal(postRow(ds, ds.gonePosts.find((p) => p.id === 20), NOW).purgeAt, null);
  assert.equal(purgeAt('2026-12-13T21:00:00Z'), '2027-01-13T20:35:00.000Z');
});

test('다시 올린 글의 흐름은 그 글 기록만으로 판단하고, 삭제된 이전 글에는 흐름을 매기지 않는다', () => {
  const oldPublished = NOW - 60 * H;
  const newPublished = NOW - 30 * H;
  const hourly = (postId, published, views) => views.map((v, h) => ({ post_id: postId, captured_at: new Date(published + (h + 0.5) * H).toISOString(), views: v }));
  const ds = buildDataset({
    accountRows: [],
    postRows: [
      { id: 3, platform: 'youtube', title: '1편', url: 'u', format: 'video', published_at: new Date(oldPublished).toISOString(), gone_at: new Date(NOW - 31 * H).toISOString(), reuploaded_as: 127, post_daily: [], post_hourly: [] },
      { id: 127, platform: 'youtube', title: '1편', url: 'u', format: 'video', published_at: new Date(newPublished).toISOString(), gone_at: null, post_daily: [], post_hourly: [] },
    ],
    recentHourlyRows: [
      ...hourly(3, oldPublished, [...ramp(10, 0, 50), ...flat(14, 450), ...ramp(5, 470, 40)]),
      ...hourly(127, newPublished, [...ramp(18, 0, 20), ...flat(12, 340)]),
    ],
  });
  const fresh = postRow(ds, ds.posts[0], NOW);
  assert.equal(fresh.signal.state, 'stalled', '이전 글의 "다시 오름"이 섞이지 않는다');
  assert.equal(fresh.signal.total, 340);
  assert.equal(postRow(ds, ds.gonePosts[0], NOW).signal, null);
});

test('조회수가 있던 글이 잠깐 0으로 들어온 기록은 받지 못한 값으로 보고, 흐름과 현재 수치에 쓰지 않는다', () => {
  const views = [...ramp(20, 0, 20), ...flat(14, 380)];
  views[30] = 0;
  views[31] = 0;
  const { post, rows } = flowPost(34, views);
  assert.deepEqual(hourlyCurve(post, rows).filter((p) => p.views === 0).map((p) => p.hour), [0], '첫 0은 실제 값');
  const s = postSignal(post, rows, NOW);
  assert.equal(s.state, 'stalled', '0에서 다시 380으로 돌아온 것을 다시 오름으로 보지 않는다');
  assert.equal(s.rebound, null);

  const ds = buildDataset({
    accountRows: [],
    postRows: [{ id: 1, platform: 'instagram', title: 't', url: 'u', format: 'reel', published_at: '2026-12-12T00:00:00Z',
      post_daily: [{ snapshot_date: '2026-12-19', views: 120, reach: 115, skip_rate: 87.1, collected_at: '2026-12-18T21:05:00Z' }],
      post_hourly: [{ captured_at: '2026-12-19T05:05:00Z', views: 0, likes: 3, reach: 0, skip_rate: 0 }] }],
  });
  const row = postRow(ds, ds.posts[0], NOW);
  assert.deepEqual([row.views, row.reach, row.skipRate, row.likes], [120, 115, 87.1, 3]);
});

test('성장 곡선도 값이 있던 글이 0으로 나온 날은 비운다', () => {
  const post = { published_at: '2026-12-10T00:00:00Z', daily: new Map([['2026-12-11', { views: 50 }], ['2026-12-12', { views: 0 }], ['2026-12-13', { views: 60 }]]) };
  assert.deepEqual(growthCurve(post).map((p) => p.views), [50, null, 60]);
});
