import { assert, assertEquals } from 'jsr:@std/assert@1';
import {
  breakouts, existingMilestoneKeys, expiries, failures, isQuietHour, type Log, milestones, type Platform, type Post,
  postFromRows, purgeAt, purgeNotices, type Run, type Snapshot, thresholdsUpTo, weekly,
} from './rules.ts';

const NOW = Date.parse('2026-12-20T03:00:00Z'); // 한국 시간 12:00
const H = 3_600_000;

// 올린 시각과 "게시 후 몇 시간째: 조회수" 로 글을 만든다.
function post(id: number, platform: Platform, publishedAgoHours: number, curve: Record<number, number>): Post {
  const published = NOW - publishedAgoHours * H;
  return {
    id, platform, title: `글${id}`, published_at: new Date(published).toISOString(),
    hourly: Object.entries(curve).map(([h, views]) => ({ captured_at: new Date(published + Number(h) * H + 60_000).toISOString(), views })),
    latestDaily: null,
  };
}

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return { now: NOW, posts: [], runs: [], tokens: [], accounts: [], weekAgo: [], daysCollected: 10, ...over };
}

Deno.test('급상승: 비교할 지난 글이 3개 미만이면 보내지 않는다', () => {
  const posts = [post(1, 'instagram', 6, { 6: 900 }), post(2, 'instagram', 100, { 6: 100 }), post(3, 'instagram', 200, { 6: 90 })];
  assertEquals(breakouts(snap({ posts })), []);
});

Deno.test('급상승: 인스타그램은 같은 시점 가운데 값의 2배 이상이고 50회 이상이면 보낸다', () => {
  const peers = [post(2, 'instagram', 100, { 6: 100 }), post(3, 'instagram', 200, { 6: 90 }), post(4, 'instagram', 300, { 5: 120 })];
  const hot = breakouts(snap({ posts: [post(1, 'instagram', 6, { 3: 50, 6: 250 }), ...peers] }));
  assertEquals(hot.map((a) => a.key), ['breakout:1']);
  assert(hot[0].body.includes('250회') && hot[0].body.includes('100회'));
  assertEquals(hot[0].urgent, false);
  assertEquals(breakouts(snap({ posts: [post(1, 'instagram', 6, { 6: 150 }), ...peers] })), []);
  const small = [post(2, 'threads', 100, { 6: 5 }), post(3, 'threads', 200, { 6: 6 }), post(4, 'threads', 300, { 6: 4 })];
  assertEquals(breakouts(snap({ posts: [post(1, 'threads', 6, { 6: 40 }), ...small] })), []);
});

Deno.test('급상승: 유튜브는 배율 없이 같은 시점 내 영상 중 1등일 때만, 유튜브 수치로만 알린다', () => {
  const peers = [post(2, 'youtube', 100, { 6: 100 }), post(3, 'youtube', 200, { 6: 300 }), post(4, 'youtube', 300, { 6: 120 })];
  const first = breakouts(snap({ posts: [post(1, 'youtube', 6, { 6: 301 }), ...peers] }));
  assertEquals(first.map((a) => a.key), ['breakout:1']);
  assert(!first[0].body.includes('배') && first[0].body.includes('300회'));
  assertEquals(breakouts(snap({ posts: [post(1, 'youtube', 6, { 6: 299 }), ...peers] })), []);
});

Deno.test('급상승: 올린 지 24시간이 지난 글은 보지 않는다', () => {
  const peers = [post(2, 'instagram', 100, { 30: 10 }), post(3, 'instagram', 200, { 30: 10 }), post(4, 'instagram', 300, { 30: 10 })];
  assertEquals(breakouts(snap({ posts: [post(1, 'instagram', 30, { 30: 999 }), ...peers] })), []);
});

const run = (id: number, platform: Platform, status: Run['status'], error: string | null = null): Run =>
  ({ id, platform, status, started_at: new Date(NOW - (100 - id) * H).toISOString(), error });

Deno.test('고장: 한 번 실패는 넘기고, 2번 연속이면 첫 실패 번호로 한 번만 알린다', () => {
  assertEquals(failures(snap({ runs: [run(5, 'instagram', 'failed', 'timeout'), run(4, 'instagram', 'success')] }), new Map()), []);
  const two = failures(snap({ runs: [run(6, 'instagram', 'failed', 'timeout'), run(5, 'instagram', 'failed', 'x'), run(4, 'instagram', 'success')] }), new Map());
  assertEquals(two.map((a) => [a.key, a.urgent]), [['fail:instagram:5', true]]);
  const three = failures(snap({ runs: [run(7, 'instagram', 'failed', 'timeout'), run(6, 'instagram', 'failed'), run(5, 'instagram', 'failed'), run(4, 'instagram', 'success')] }), new Map());
  assertEquals(three[0].key, 'fail:instagram:5');
});

Deno.test('고장: 연결이 끊긴 실패는 한 번이어도 바로 알린다', () => {
  const a = failures(snap({ runs: [run(5, 'youtube', 'failed', '유튜브 연결이 끊겼음(권한 해제 또는 6개월 미사용)')] }), new Map());
  assertEquals(a.map((x) => [x.key, x.title]), [['fail:youtube:5', '유튜브 연결이 끊겼어요']]);
});

Deno.test('복구: 알린 고장이 있으면 다시 성공했을 때 한 번 알리고, 이미 알렸으면 다시 안 보낸다', () => {
  const runs = [run(8, 'threads', 'success'), run(7, 'threads', 'failed')];
  const open: Log = new Map([['fail:threads:6', { resolved: false }]]);
  assertEquals(failures(snap({ runs }), open).map((a) => [a.key, a.kind]), [['ok:fail:threads:6', 'recovery']]);
  assertEquals(failures(snap({ runs }), new Map([['fail:threads:6', { resolved: true }]])), []);
});

Deno.test('만료: 기한 없는 연결은 넘기고, 14일 안이면 14일 알림, 3일 안이면 3일 알림', () => {
  const at = (days: number) => new Date(NOW + days * 24 * H + H).toISOString();
  const keys = expiries(snap({ tokens: [
    { platform: 'youtube', expires_at: 'infinity' },
    { platform: 'instagram', expires_at: at(10) },
    { platform: 'threads', expires_at: at(2) },
  ] })).map((a) => a.key);
  assertEquals(keys, [`expiry14:instagram:${at(10).slice(0, 10)}`, `expiry3:threads:${at(2).slice(0, 10)}`]);
  assertEquals(expiries(snap({ tokens: [{ platform: 'instagram', expires_at: at(20) }] })), []);
});

Deno.test('첫 기록: 기록선은 10, 20, 50, 100 … 이고, 여러 선을 한 번에 넘으면 가장 높은 것만 알린다', () => {
  assertEquals(thresholdsUpTo(9), []);
  assertEquals(thresholdsUpTo(230), [10, 20, 50, 100, 200]);
  const s = snap({ accounts: [{ platform: 'youtube', followers: 230, totalViews: null }] });
  const { alerts, silent } = milestones(s, new Map([['mile:youtube:followers:10', { resolved: false }]]));
  assertEquals(alerts.map((a) => a.key), ['mile:youtube:followers:200']);
  assert(alerts[0].body.includes('200명') && alerts[0].body.includes('230명'));
  assertEquals(silent, ['mile:youtube:followers:20', 'mile:youtube:followers:50', 'mile:youtube:followers:100']);
  const log: Log = new Map(existingMilestoneKeys(s).map((k) => [k, { resolved: false }]));
  assertEquals(milestones(s, log).alerts, []);
});

Deno.test('밤 11시부터 아침 8시 전까지는 조용한 시간', () => {
  const kst = (h: number, m = 0) => Date.parse(`2026-12-20T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+09:00`);
  assertEquals([kst(22, 59), kst(23), kst(3), kst(7, 59), kst(8)].map(isQuietHour), [false, true, true, true, false]);
});

Deno.test('주간 요약: 지난주 값이 있으면 나란히 적고, 기록이 짧으면 그렇다고 적는다', () => {
  const s = snap({
    daysCollected: 3,
    accounts: [{ platform: 'youtube', followers: 7, totalViews: 400 }],
    weekAgo: [{ platform: 'youtube', followers: 5, totalViews: null }],
    posts: [post(1, 'youtube', 30, { 20: 115 })],
  });
  const w = weekly(s);
  assertEquals(w.key, 'weekly:2026-12-20');
  assert(w.body.includes('구독자 7 (지난주 5)'));
  assert(w.body.includes('전체 조회 400'));
  assert(w.body.includes('가장 많이 본 글 「글1」 115회'));
  assert(w.body.includes('7일 넘게 쌓인 뒤'));
});

Deno.test('삭제 영상 정리: 사라진 뒤 30일이 지난 다음 첫 정리 시각(20:35 UTC)에 지운다', () => {
  assertEquals(new Date(purgeAt('2026-12-13T12:19:39Z')).toISOString(), '2027-01-12T20:35:00.000Z');
  assertEquals(new Date(purgeAt('2026-12-13T21:00:00Z')).toISOString(), '2027-01-13T20:35:00.000Z');
});

Deno.test('삭제 영상 정리: 지우기 3일 전부터 한 번 알리고, 그 전이나 지난 뒤에는 알리지 않는다', () => {
  const gone = { id: 3, title: '퇴근길', gone_at: '2026-12-13T12:19:39Z' };
  const at = purgeAt(gone.gone_at);
  const before = purgeNotices(snap({ now: at - 3 * 24 * H - H, goneVideos: [gone] }));
  assertEquals(before, []);
  const notice = purgeNotices(snap({ now: at - 3 * 24 * H + H, goneVideos: [gone] }));
  assertEquals(notice.map((a) => [a.key, a.kind, a.urgent]), [['purge:3:2026-12-13', 'purge', false]]);
  assert(notice[0].body.includes('1월 13일 05:35') && notice[0].body.includes('퇴근길'));
  assertEquals(purgeNotices(snap({ now: at + H, goneVideos: [gone] })), []);
});

Deno.test('메타가 잠깐 0으로 준 조회수: 값이 있던 글의 0 기록은 빼서 급상승 비교와 첫 기록을 흔들지 않는다', () => {
  const published = NOW - 300 * H;
  const at = (h: number) => new Date(published + h * H + 60_000).toISOString();
  const p = postFromRows({
    id: 4, platform: 'instagram', title: '글4', published_at: new Date(published).toISOString(),
    post_hourly: [{ captured_at: at(6), views: 0 }, { captured_at: at(5), views: 120 }, { captured_at: at(0), views: 0 }],
    post_daily: [{ collected_at: at(7), views: 0 }],
  });
  assertEquals(p.hourly.map((r) => r.views), [0, 120], '처음 0은 실제 값, 120 뒤의 0은 뺀다');
  assertEquals(p.latestDaily, null, '하루 기록도 0이면 받지 못한 값');

  const peers = [post(2, 'instagram', 100, { 6: 100 }), post(3, 'instagram', 200, { 6: 90 }), p];
  assertEquals(breakouts(snap({ posts: [post(1, 'instagram', 6, { 6: 190 }), ...peers] })), [], '0 대신 120으로 비교해 가운데 값 100의 2배가 안 된다');

  const fresh = postFromRows({
    id: 5, platform: 'instagram', title: '새 글', published_at: new Date(NOW - 30 * H).toISOString(),
    post_hourly: [{ captured_at: new Date(NOW - 3 * H).toISOString(), views: 120 }],
    post_daily: [{ collected_at: new Date(NOW - H).toISOString(), views: 0 }],
  });
  const summary = weekly(snap({ posts: [fresh], accounts: [{ platform: 'instagram', followers: 3, totalViews: null }] }));
  assert(summary.body.includes('「새 글」 120회'), '주간 요약의 가장 많이 본 글이 0회로 나오지 않는다');
});
