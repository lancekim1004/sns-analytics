import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, buildDataset, collectionHealth, dailyViews, rankPosts, summarize } from '../docs/metrics.js';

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
  assert.equal(s.total.views7, null, '빈 날이 낀 7일 합계는 비움');
  assert.equal(s.total.followersChange, 7, '팔로워는 7일 전 기록이 있으면 비교');
});

test('14일 넘게 쌓이면 지난주 대비 조회수 비교가 나온다', () => {
  const ds = youtubeDataset(dates('2026-12-06', 15));
  const s = summarize(ds, NOW);
  assert.equal(s.endDate, '2026-12-20');
  assert.equal(s.total.views7, 70);
  assert.equal(s.total.viewsChange, 0);
  assert.equal(s.total.followers, 114);
});

test('첫날에는 비교 값이 모두 비어 있다', () => {
  const s = summarize(youtubeDataset(['2026-12-20']), NOW);
  assert.equal(s.total.followers, 100);
  assert.equal(s.total.followersChange, null);
  assert.equal(s.total.views7, null);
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
