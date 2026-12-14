import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config.js?v=14bfe8bb13';
import {
  addDays, buildDataset, collectionHealth, findRebound, FLOW, growthCurve, hourlyCurve, koreaToday, MIN_PEERS, NO_MULTIPLE_PLATFORMS, PLATFORMS, postRow, rankPosts, sortByFirstDay, summarize, trendSeries, twinOf,
} from './metrics.js?v=14bfe8bb13';
import { mountLineChart } from './chart.js?v=14bfe8bb13';

const db = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
const app = document.getElementById('app');
const tabs = document.getElementById('tabs');

const FORMAT_LABEL = { video: '영상', short: '쇼츠', reel: '릴스', photo: '사진', carousel: '여러 장', text: '글' };
const PLATFORM_NAME = Object.fromEntries(PLATFORMS.map((p) => [p.id, p.name]));
const FOLLOWER_WORD = { youtube: '구독자', instagram: '팔로워', threads: '팔로워' };
// 유튜브 Data API 는 공유 수를 주지 않는다.
const NO_SHARES = new Set(['youtube']);
const REFRESH_AFTER_MS = 5 * 60_000;
const TOKEN_WARN_DAYS = 14;
const TRACK_DAYS = 90;
// 시간 기록은 올린 지 7일 안의 글에만 쌓이고 30일 뒤 지워진다.
const HOURLY_DAYS = 7;
const HOURLY_KEEP_DAYS = 30;
const DAY_MS = 86_400_000;
// 유튜브 분석 유입 경로(insightTrafficSourceType) 이름 - developers.google.com/youtube/analytics/dimensions
const TRAFFIC_NAME = {
  RELATED_VIDEO: '추천 영상', SUBSCRIBER: '탐색(홈·구독 피드)', YT_SEARCH: '유튜브 검색', SHORTS: '쇼츠 피드',
  EXT_URL: '외부 사이트', NO_LINK_OTHER: '직접·알 수 없음', NOTIFICATION: '알림', PLAYLIST: '재생목록',
  YT_CHANNEL: '채널 페이지', YT_OTHER_PAGE: '유튜브 기타 화면', HASHTAGS: '해시태그', END_SCREEN: '최종 화면',
  ADVERTISING: '광고', NO_LINK_EMBEDDED: '다른 사이트에 넣은 영상', SHORTS_CONTENT_LINKS: '쇼츠 관련 링크',
  SOUND_PAGE: '쇼츠 사운드', VIDEO_REMIXES: '리믹스', END_SCREEN_ELEMENT: '최종 화면', ANNOTATION: '특수효과',
  CAMPAIGN_CARD: '캠페인 카드', LIVE_REDIRECT: '라이브 전환', PRODUCT_PAGE: '상품 페이지', PROMOTED: '유튜브 홍보', WATCH_WITH: '함께 보기',
};

// platform: null이면 전체, 아니면 그 플랫폼만 (홈, 게시글, 추이가 같이 씀). detail: 열어 본 게시글 id.
// sort: 게시글 순위 기준 'views'(지금 조회수) | 'firstDay'(게시 후 24시간 조회수).
// hourly: 게시글 id → 상세 화면에서 불러온 시간 기록. notice: "지금 수집" 결과 안내.
const state = {
  tab: 'home', windowDays: 7, sort: 'views', platform: null, trendUnit: 'day', detail: null, data: null, loadedAt: 0,
  hourly: new Map(), collecting: false, notice: [],
};
// 화면을 그린 뒤 폭을 재서 넣을 그래프들.
let pendingCharts = [];

// ---------- 표시 형식 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const compact = new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 });
const fmt = (n) => (n == null ? '–' : Math.abs(n) < 10_000 ? n.toLocaleString('ko-KR') : compact.format(n));
const dateTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const shortDate = (iso) => { const [, m, d] = iso.split('-'); return `${Number(m)}월 ${Number(d)}일`; };
const slashDate = (iso) => { const [, m, d] = iso.split('-'); return `${Number(m)}/${Number(d)}`; };
const times = (m) => `${m >= 10 ? Math.round(m) : m.toFixed(1)}배`;
const afterText = (days) => (days <= 1 ? '내일' : `${days}일 뒤`);
const waitText = (days) => `${afterText(days)}부터`;
// 지난주 비교에 필요한 기록 일수. 팔로워는 7일 전 기록 하나, 조회수는 이번 7일과 지난 7일의 하루 조회수
// (하루 조회수는 전날 기록이 있어야 계산되는 플랫폼이 있어 첫날 다음부터 14일).
const followerWaitDays = (s) => Math.max(1, 8 - s.daysCollected);
const viewsWaitDays = (s) => Math.max(1, 15 - s.daysCollected);

function whenKorean(iso) {
  const day = koreaToday(Date.parse(iso));
  const today = koreaToday();
  const time = dateTime.format(new Date(iso)).split(' ').at(-1);
  if (day === today) return `오늘 ${time}`;
  if (day === addDays(today, -1)) return `어제 ${time}`;
  return dateTime.format(new Date(iso));
}

function ageKorean(iso) {
  const days = Math.floor((Date.parse(koreaToday()) - Date.parse(koreaToday(Date.parse(iso)))) / 86_400_000);
  return days <= 0 ? '오늘' : days === 1 ? '어제' : `${days}일 전`;
}

function deltaHtml(change, before, unit = '') {
  if (change == null) return '';
  const cls = change > 0 ? 'up' : change < 0 ? 'down' : '';
  const arrow = change > 0 ? '▲' : change < 0 ? '▼' : '−';
  const pct = before ? ` (${change > 0 ? '+' : ''}${((change / before) * 100).toFixed(1)}%)` : '';
  return `<span class="delta ${cls}">${arrow} ${fmt(Math.abs(change))}${unit}${pct}</span>`;
}

// ---------- 데이터 ----------
// 한 번에 1,000줄까지만 오므로 나눠 받는다.
async function allRows(query) {
  const data = [];
  for (let from = 0; ; from += 1000) {
    const page = await query().range(from, from + 999);
    if (page.error) return page;
    data.push(...page.data);
    if (page.data.length < 1000) return { data, error: null };
  }
}

async function load() {
  // 주별 추이 12주 + 지난주 비교 여유
  const since = addDays(koreaToday(), -98);
  const postsSince = new Date(Date.now() - (TRACK_DAYS + 16) * 86_400_000).toISOString();
  const hourlySince = new Date(Date.now() - 2 * DAY_MS).toISOString();
  const flowSince = new Date(Date.now() - (HOURLY_DAYS + 1) * DAY_MS).toISOString();
  const [accounts, posts, runs, tokens, accountHourly, firstDay, recentHourly, traffic, purges] = await Promise.all([
    db.from('account_daily').select('platform, snapshot_date, followers, total_views, views_day, reach_followers, reach_non_followers, collected_at').gte('snapshot_date', since),
    // 성장 곡선과 평소 대비 배율에 게시 후 전체 기록이 필요하다. 시간 기록은 게시글마다 가장 최근 것 하나만.
    db.from('posts')
      .select(`id, platform, title, url, format, published_at, gone_at, reuploaded_as,
        post_daily(snapshot_date, views, likes, comments, shares, saves, reach, avg_watch_ms, follows, profile_visits, skip_rate, avg_view_pct, collected_at),
        post_hourly(captured_at, views, likes, comments, shares, saves, reach, avg_watch_ms, follows, profile_visits, skip_rate, avg_view_pct)`)
      .gte('published_at', postsSince)
      .order('captured_at', { referencedTable: 'post_hourly', ascending: false })
      .limit(1, { referencedTable: 'post_hourly' }),
    db.from('collection_runs').select('platform, status, started_at, finished_at, error').order('started_at', { ascending: false }).limit(60),
    db.from('token_status').select('platform, expires_at, scopes'),
    db.from('account_hourly').select('platform, captured_at, followers').gte('captured_at', hourlySince)
      .order('captured_at', { ascending: false }).limit(100),
    db.from('post_first_day').select('post_id, captured_at, views'),
    allRows(() => db.from('post_hourly').select('post_id, captured_at, views').gte('captured_at', flowSince).order('captured_at')),
    db.from('post_traffic_daily').select('post_id, snapshot_date, source, views').gte('snapshot_date', addDays(koreaToday(), -7)),
    db.from('purge_log').select('purged_at, platform, post_id, gone_at, post_rows, daily_rows, hourly_rows, traffic_rows')
      .order('purged_at', { ascending: false }).limit(20),
  ]);
  const failed = [accounts, posts, runs, tokens, accountHourly, firstDay, recentHourly, traffic, purges].find((r) => r.error);
  if (failed) throw new Error(failed.error.message);
  state.data = {
    ds: buildDataset({
      accountRows: accounts.data, postRows: posts.data, accountHourlyRows: accountHourly.data, firstDayRows: firstDay.data,
      recentHourlyRows: recentHourly.data, trafficRows: traffic.data,
    }),
    runs: runs.data,
    tokens: tokens.data,
    purges: purges.data,
  };
  state.loadedAt = Date.now();
}

async function refresh(notice = []) {
  app.innerHTML = '<p class="center muted">불러오는 중…</p>';
  state.notice = notice;
  state.hourly.clear();
  try {
    await load();
    render();
  } catch (e) {
    app.innerHTML = `<div class="warn">불러오지 못했습니다: ${esc(e.message)}</div>`;
  }
}

// ---------- 알림 (웹 푸시) ----------
// 아이폰은 홈 화면에 추가한 앱에서만 웹 푸시를 받을 수 있다 - webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
// 구독 정보는 알림 함수가 받아 대시보드가 읽을 수 없는 표에 둔다. 서버는 로그인한 소유자인지 확인한다.
const NOTIFY_URL = `${SUPABASE_URL}/functions/v1/notify`;
const swReady = 'serviceWorker' in navigator ? navigator.serviceWorker.register('sw.js').catch(() => null) : Promise.resolve(null);
const push = { status: 'checking', message: '', busy: false, key: null, reg: null, synced: false };

function isIOS() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function keyBytes(base64url) {
  const s = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function authHeaders() {
  const { data } = await db.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('로그인이 풀렸어요. 다시 로그인해 주세요.');
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

async function callNotify(path, body) {
  const res = await fetch(`${NOTIFY_URL}/${path}`, { method: 'POST', headers: await authHeaders(), body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 502) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function checkPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    push.status = isIOS() && !isStandalone() ? 'ios-browser' : 'unsupported';
    return;
  }
  if (Notification.permission === 'denied') {
    push.status = 'denied';
    return;
  }
  push.reg = await swReady;
  if (!push.reg) {
    push.status = 'unsupported';
    return;
  }
  // 버튼을 누른 순간 바로 구독을 요청할 수 있게 열쇠를 미리 받아 둔다(아이폰은 누른 직후에만 허락 창을 띄운다).
  if (!push.key) {
    const res = await fetch(`${NOTIFY_URL}/key`).catch(() => null);
    push.key = res?.ok ? (await res.json()).publicKey : null;
  }
  const sub = await push.reg.pushManager.getSubscription();
  push.status = sub && Notification.permission === 'granted' ? 'on' : 'off';
  // 서버 기록이 사라졌을 때를 대비해 열 때마다 한 번 다시 등록한다.
  if (sub && push.status === 'on' && !push.synced) {
    push.synced = true;
    callNotify('subscribe', sub.toJSON()).catch(() => {});
  }
}

async function enablePush() {
  if (!push.reg || !push.key) {
    push.message = '알림 준비가 아직 안 됐어요. 잠시 뒤 다시 눌러 주세요.';
    return;
  }
  try {
    const sub = await push.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(push.key) });
    await callNotify('subscribe', sub.toJSON());
    push.synced = true;
    push.message = '알림을 켰어요. 시험 알림을 보내 보세요.';
  } catch (e) {
    push.message = Notification.permission === 'denied' ? '' : `알림을 켜지 못했어요: ${e.message}`;
  }
  await checkPush();
}

async function sendTestPush() {
  try {
    const r = await callNotify('test');
    if (!r.devices) push.message = '등록된 기기가 없어요. 알림 켜기를 다시 눌러 주세요.';
    else if (r.ok) push.message = '시험 알림을 보냈어요. 1분 안에 오지 않으면 알려 주세요.';
    else push.message = `보내지 못했어요: ${r.errors?.[0] ?? '이유 모름'}`;
  } catch (e) {
    push.message = `보내지 못했어요: ${e.message}`;
  }
}

function pushCardInner() {
  const text = {
    checking: '알림 상태를 확인하는 중이에요.',
    'ios-browser': '아이폰은 홈 화면에 추가한 앱에서만 알림을 받을 수 있어요. 홈 화면의 SNS 분석 아이콘으로 열어 주세요.',
    unsupported: '이 브라우저는 알림을 받을 수 없어요.',
    denied: '알림이 막혀 있어요. 기기 설정의 알림에서 SNS 분석을 찾아 알림을 허용해 주세요.',
    off: '새 글 급상승, 수집 고장, 월요일 주간 요약, 첫 기록을 알려 드려요. 밤 11시부터 아침 8시까지는 고장 알림만 와요.',
    on: '알림이 켜져 있어요. 알림은 가끔 늦거나 빠질 수 있어서, 고장은 홈 위쪽 경고에도 계속 떠요.',
  }[push.status];
  const busy = push.busy ? ' disabled' : '';
  const button = push.status === 'off'
    ? `<button type="button" class="icon-btn" data-action="push-on"${busy}>알림 켜기</button>`
    : push.status === 'on' ? `<button type="button" class="icon-btn" data-action="push-test"${busy}>${push.busy ? '보내는 중…' : '시험 알림 보내기'}</button>` : '';
  return `<h2 class="section-title">알림</h2><p class="note">${esc(text)}</p>
    ${push.message ? `<p class="note">${esc(push.message)}</p>` : ''}${button ? `<div class="push-actions">${button}</div>` : ''}`;
}

function paintPushCard() {
  const card = app.querySelector('#push-card');
  if (card) card.innerHTML = pushCardInner();
}

async function refreshPushCard() {
  await checkPush().catch(() => { push.status = 'unsupported'; });
  paintPushCard();
}

// ---------- 지금 수집 ----------
// 연결된 플랫폼마다 수집기를 부른다. 서버가 로그인한 소유자인지 확인하고,
// 같은 플랫폼을 10분 안에 다시 수집하려 하면 기다릴 시간을 돌려준다.
async function collectOne(platform, accessToken) {
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/collect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 429) return { platform, result: 'wait', seconds: body.retryAfter ?? 600 };
    if (!res.ok) return { platform, result: 'failed', error: body.error ?? `HTTP ${res.status}` };
    return { platform, result: body.status === 'partial' ? 'partial' : 'ok' };
  } catch (e) {
    return { platform, result: 'failed', error: e.message };
  }
}

// 받침이 있으면 '은', 없으면 '는'.
function topic(word) {
  const code = word.charCodeAt(word.length - 1) - 0xac00;
  return `${word}${code >= 0 && code < 11172 && code % 28 ? '은' : '는'}`;
}

function collectNotice(results) {
  const names = (rs) => rs.map((r) => PLATFORM_NAME[r.platform]).join('·');
  const done = results.filter((r) => r.result === 'ok' || r.result === 'partial');
  const waiting = results.filter((r) => r.result === 'wait');
  const lines = [];
  if (done.length) lines.push(`${names(done)} 방금 수집했어요.`);
  if (waiting.length) {
    const minutes = Math.max(...waiting.map((r) => Math.ceil(r.seconds / 60)));
    lines.push(`${topic(names(waiting))} 10분 안에 이미 수집해서 ${minutes}분 뒤에 다시 할 수 있어요.`);
  }
  for (const r of results.filter((x) => x.result === 'failed')) lines.push(`${PLATFORM_NAME[r.platform]} 수집 실패: ${r.error}`);
  return lines;
}

async function collectNow() {
  if (state.collecting || !state.data) return;
  const platforms = collectionHealth(state.data.runs).filter((h) => h.state !== 'none').map((h) => h.platform);
  if (!platforms.length) {
    state.notice = ['연결된 플랫폼이 없어요.'];
    render();
    return;
  }
  state.collecting = true;
  render();
  const { data } = await db.auth.getSession();
  const token = data.session?.access_token;
  const results = token
    ? await Promise.all(platforms.map((p) => collectOne(p, token)))
    : [{ platform: platforms[0], result: 'failed', error: '로그인이 풀렸어요. 다시 로그인해 주세요.' }];
  state.collecting = false;
  await refresh(collectNotice(results));
}

function noticeHtml() {
  return state.notice.length ? `<div class="notice" role="status">${state.notice.map((l) => `<p>${esc(l)}</p>`).join('')}</div>` : '';
}

// ---------- 플랫폼 필터 (선택은 위쪽 버튼 줄에서만) ----------
function availablePlatforms(ds) {
  const has = new Set([...ds.accounts.values()].map((a) => a.platform).concat(ds.posts.map((p) => p.platform)));
  return PLATFORMS.filter((p) => has.has(p.id)).map((p) => p.id);
}

function selectedPlatform(ds) {
  if (state.platform && !availablePlatforms(ds).includes(state.platform)) state.platform = null;
  return state.platform;
}

function filterHtml(ds) {
  const available = availablePlatforms(ds);
  const chip = (id, label) => {
    const on = (state.platform ?? '') === id;
    const disabled = id && !available.includes(id);
    return `<button type="button" data-platform="${id}" aria-pressed="${on}"${disabled ? ' disabled title="연결 전"' : ''}>
      ${id ? `<span class="dot ${id}"></span>` : ''}${esc(label)}</button>`;
  };
  return `<div class="chips" role="group" aria-label="플랫폼 선택">
    ${chip('', '전체')}${PLATFORMS.map((p) => chip(p.id, p.name)).join('')}</div>`;
}

// ---------- 홈 ----------
// 조회수 카드: 7일 치 하루 조회수가 모이면 최근 7일 합계, 그 전에는 플랫폼과 상관없이 누적 조회수.
// 계산되는 최근 n일 조회수가 있으면 누적 아래에 작게 적는다.
function viewsTileHtml(fig, cumulative, prefix) {
  let label;
  let value;
  let foot;
  if (fig.kind === 'window' && fig.days === 7) {
    label = '최근 7일 조회수';
    value = fig.value;
    foot = fig.change != null ? `<div>지난주보다 ${deltaHtml(fig.change, fig.prev)}</div>` : '<div class="delta">지난주 비교 전</div>';
  } else {
    label = '누적 조회수';
    value = cumulative;
    foot = `<div class="delta">최근 ${TRACK_DAYS}일 올린 글 합계</div>${fig.kind === 'window' ? `<div class="delta">최근 ${fig.days}일 ${fmt(fig.value)}</div>` : ''}`;
  }
  return `<div class="tile"><div class="label">${prefix}${label}</div><div class="value">${fmt(value)}</div>${foot}</div>`;
}

// 플랫폼별 표의 큰 숫자는 세 플랫폼 모두 게시글 누적 합계. 계산되는 최근 n일 조회수가 있으면 아래에 작게
// (지난주 대비 증감은 위 카드에서 플랫폼을 고르면 보인다).
function recentViewsHtml(fig) {
  return fig.kind === 'window' ? `<small class="muted">최근 ${fig.days}일 ${fmt(fig.value)}</small>` : '';
}

function statusLineHtml(s) {
  const fig = s.total.views;
  if (fig.kind === 'window' && fig.days === 7 && fig.change != null) {
    const pct = fig.prev ? Math.round((Math.abs(fig.change) / fig.prev) * 100) : null;
    if (fig.change > 0) return `<p class="status-line up">지난주보다 조회수가 ${pct != null ? `${pct}% ` : ''}늘었어요</p>`;
    if (fig.change < 0) return `<p class="status-line down">지난주보다 조회수가 ${pct != null ? `${pct}% ` : ''}줄었어요</p>`;
    return '<p class="status-line">지난주와 조회수가 같아요</p>';
  }
  const views = waitText(viewsWaitDays(s));
  const when = s.total.followersChange == null
    ? `팔로워는 ${afterText(followerWaitDays(s))}, 조회수는 ${views}`
    : `조회수는 ${views}`;
  return `<p class="status-line">기록 ${s.daysCollected}일째 · ${when} 지난주와 비교해요</p>`;
}

// 쓰레드는 수집기가 자동 갱신한다. 인스타그램은 메타 문서에 서버 쪽 연장 방법이 없어 만료 전에 다시 받아야 할 수 있다.
// 유튜브는 기한이 없고(infinity), 끊기면 수집 실패로 같은 자리에 뜬다.
function tokenWarnings(tokens) {
  return tokens.map((t) => {
    const days = Math.floor((Date.parse(t.expires_at) - Date.now()) / 86_400_000);
    if (!(days < TOKEN_WARN_DAYS)) return ''; // 만료 기한이 없으면(infinity) 경고하지 않는다
    const name = PLATFORM_NAME[t.platform];
    const label = days < 0 ? `${name} 연결이 만료됐어요` : `${name} 연결이 ${days === 0 ? '오늘' : `${days}일 뒤`} 만료돼요`;
    return `<div class="warn"><b>⚠ ${esc(label)}</b><p>만료되면 수집이 멈춰요. 안내서대로 다시 연결해 주세요.</p></div>`;
  }).join('');
}

function problemsHtml(health) {
  return health.filter((h) => ['failed', 'stale', 'partial'].includes(h.state)).map((h) => {
    const label = { failed: '수집 실패', stale: '하루 넘게 수집 안 됨', partial: '일부만 수집됨' }[h.state];
    const since = h.lastSuccessAt ? `마지막 성공 ${whenKorean(h.lastSuccessAt)}` : '성공한 수집 없음';
    return `<details class="warn"><summary>⚠ ${esc(h.name)} ${label}</summary>
      <p>${esc(since)}</p>${h.error ? `<p>${esc(h.error)}</p>` : ''}</details>`;
  }).join('');
}

function lastCollectedText(health) {
  const lastAt = health.map((h) => h.lastSuccessAt).filter(Boolean).sort().at(-1);
  return lastAt ? `마지막 수집 ${whenKorean(lastAt)}` : '';
}

function renderHome() {
  const { ds, runs, tokens } = state.data;
  const s = summarize(ds);
  const health = collectionHealth(runs);
  const byPlatform = Object.fromEntries(s.rows.map((r) => [r.platform, r]));
  const selected = selectedPlatform(ds);

  const empty = ds.dates.length === 0 && runs.length === 0 && tokens.length === 0;
  const header = `
    <header class="top">
      <div><h1>오늘의 요약</h1><div class="sub">${empty ? '기록 없음' : `${esc(shortDate(s.endDate))} 수집 기준`}</div></div>
      <button class="icon-btn" data-action="collect"${state.collecting ? ' disabled' : ''}>${state.collecting ? '수집 중…' : '지금 수집'}</button>
    </header>${noticeHtml()}`;
  const pushCard = `<div class="card" id="push-card">${pushCardInner()}</div>`;
  const foot = `${pushCard}<footer class="foot"><span>${esc(lastCollectedText(health))}</span>
    <button type="button" class="text-btn" data-action="logout">로그아웃</button></footer>`;
  if (empty) {
    app.innerHTML = `${header}
    <div class="card"><p class="status-line">볼 수 있는 기록이 없어요</p>
      <p class="note">첫 수집 전이거나, 이 계정이 아직 소유자로 등록되지 않았어요.</p></div>${foot}`;
    return;
  }

  // 카드 수치: 전체면 합계, 플랫폼을 골랐으면 그 플랫폼 줄
  const v = selected ? byPlatform[selected] : s.total;
  const prefix = selected ? `${esc(PLATFORM_NAME[selected])} · ` : '';
  const followersLabel = selected ? `${prefix}${FOLLOWER_WORD[selected]}` : '팔로워 합계';
  const tiles = v
    ? `<div class="tiles${selected ? ` picked ${selected}` : ''}">
        ${viewsTileHtml(v.views, v.cumulativeViews, prefix)}
        <div class="tile"><div class="label">${followersLabel}</div><div class="value">${fmt(v.followers)}</div>
          ${v.followersChange != null ? `<div>지난주보다 ${deltaHtml(v.followersChange)}</div>` : `<div class="delta">지난주 비교는 ${waitText(followerWaitDays(s))}</div>`}</div>
      </div>`
    : `<div class="card"><p class="note">${esc(PLATFORM_NAME[selected])} 기록이 아직 없어요.</p></div>`;

  // 플랫폼별 목록은 수치만 보여 준다(선택은 위쪽 버튼 줄).
  const platformRows = health.map((h) => {
    const r = byPlatform[h.platform];
    const name = `<span class="pname"><span class="dot ${h.platform}"></span>${esc(h.name)}</span>`;
    if (!r) return `<li class="prow">${name}<span class="none">${h.state === 'none' ? '연결 전' : '기록 없음'}</span></li>`;
    return `<li class="prow">${name}
      <span class="metric"><small class="muted">${FOLLOWER_WORD[h.platform]}</small><b>${fmt(r.followers)}</b>${deltaHtml(r.followersChange)}</span>
      <span class="metric"><small class="muted">누적 조회</small><b>${fmt(r.cumulativeViews)}</b>${recentViewsHtml(r.views)}</span></li>`;
  }).join('');

  app.innerHTML = `${header}
    ${tokenWarnings(tokens)}${problemsHtml(health)}
    ${filterHtml(ds)}
    ${tiles}
    ${statusLineHtml(s)}
    <div class="card"><h2 class="section-title">플랫폼별</h2><ul class="platforms">${platformRows}</ul>${reachSplitHtml(ds, selected)}</div>
    ${foot}`;
}

// 인스타그램 계정 도달을 팔로워·비팔로워로 나눈 값(가장 최근 하루). 인스타는 게시글 단위로는 나눠 주지 않는다.
function reachSplitHtml(ds, selected) {
  if (selected && selected !== 'instagram') return '';
  const split = reachSplit(ds);
  if (!split) return '';
  const r = split.row;
  return `<p class="note reach-split">인스타그램 ${esc(shortDate(addDays(split.date, -1)))} 하루 도달: <span class="nowrap">팔로워 <b class="num">${fmt(r.reach_followers)}</b>명</span> · <span class="nowrap">비팔로워 <b class="num">${fmt(r.reach_non_followers)}</b>명</span></p>`;
}

function reachSplit(ds) {
  const date = [...ds.dates].reverse().find((d) => ds.accounts.get(`instagram|${d}`)?.reach_non_followers != null);
  return date ? { date, row: ds.accounts.get(`instagram|${date}`) } : null;
}

// ---------- 게시글 ----------
// ---------- 흐름 ----------
const FLOW_LABEL = { early: '아직 판단하기 일러요', spreading: '계속 퍼지는 중', rebound: '멈췄다가 다시 오르는 중', unknown: '기록이 더 쌓이면 판단해요' };
const flowLabel = (sig) => (sig.state === 'stalled' ? (sig.ageHours <= HOURLY_DAYS * 24 ? '초기 노출에서 멈춤' : '지금은 멈춤') : FLOW_LABEL[sig.state]);
const spanText = (n, unit) => (unit === 'hour' ? `${n}시간` : n === 1 ? '하루' : `${n}일`);
const trafficName = (source) => TRAFFIC_NAME[source] ?? source;
// 조회 증가로 추천 여부를 미루어 본 판단은 추정이라고 붙인다. "아직 이르다·기록 부족"은 판단이 아니라서 붙이지 않는다.
const ESTIMATED_FLOW = new Set(['spreading', 'stalled', 'rebound']);
const estTag = (sig) => (ESTIMATED_FLOW.has(sig.state) ? ' <small class="est">추정</small>' : '');

function reboundText(r, unit) {
  const when = unit === 'hour' ? whenKorean(r.to.at) : shortDate(r.to.at);
  return `${spanText(r.stall, unit)} 그대로였다가 ${when}부터 +${fmt(r.gain)}회`;
}

// 근거 숫자: 최근 증가(또는 다시 오른 때)와 전체 조회수. 받은 값의 차이만 쓴다.
function flowFacts(sig) {
  return flowFactParts(sig).join(' · ');
}

// 좁은 화면에서 "120회"가 "120 / 회"로 끊기지 않게 조각마다 묶는다.
function flowFactsHtml(sig) {
  return flowFactParts(sig).map((t) => `<span class="nowrap">${esc(t)}</span>`).join(' · ');
}

function flowFactParts(sig) {
  const parts = [];
  if (sig.state === 'rebound' && sig.rebound) parts.push(reboundText(sig.rebound, sig.unit));
  else if (sig.recent?.span > 0) parts.push(`최근 ${spanText(sig.recent.span, sig.unit)} +${fmt(sig.recent.gain)}회`);
  if (sig.total != null) parts.push(`전체 ${fmt(sig.total)}회`);
  return parts;
}

// 유튜브는 정책상 직접 만든 판단 말을 붙이지 않는다. 유튜브가 준 숫자를 많은 순으로 늘어놓기만 한다.
function signalLineHtml(p) {
  const facts = flowFactsHtml(p.signal);
  if (p.platform === 'youtube') {
    const top = p.traffic?.sources[0];
    const html = [top ? `<span class="nowrap">${esc(`가장 많은 유입 경로 ${trafficName(top.source)} ${fmt(top.views)}회`)}</span>` : '', facts].filter(Boolean).join(' · ');
    return html ? `<div class="signal muted">${html}</div>` : '';
  }
  return `<div class="signal"><b>${esc(flowLabel(p.signal))}</b>${estTag(p.signal)}${facts ? ` <span class="muted">${facts}</span>` : ''}</div>`;
}

// 다시 올린 글은 이전 글 기록을 판단에 섞지 않는다. 이전 글은 아래 그래프에서 비교로만 보여 준다.
function reuploadNote(post, twin) {
  if (!twin || post.gone_at) return '';
  const unit = post.platform === 'youtube' ? '영상' : '글';
  const what = post.platform === 'youtube' ? '흐름 숫자' : '흐름 판단과 숫자';
  return `<p class="note">다시 올린 ${unit}이라 ${what}는 이 ${unit} 기록만 써요. 이전 ${unit}(삭제됨)은 아래 그래프에서 비교로만 보여요.</p>`;
}

function flowCardHtml(info, post, twin) {
  const sig = info.signal;
  const facts = flowFacts(sig);
  const earlier = sig.rebound && sig.state !== 'rebound' ? `<p class="note">멈췄다가 다시 오른 때: ${esc(reboundText(sig.rebound, sig.unit))}</p>` : '';
  if (info.platform === 'youtube') {
    return `<div class="card"><h2 class="section-title">시간별 흐름</h2>
      <p class="note">${facts ? esc(facts) : '기록이 더 쌓이면 보여요.'}</p>${earlier}${reuploadNote(post, twin)}
      <p class="note muted">유튜브는 정책상 직접 만든 판단 말을 붙이지 않고, 유튜브가 준 조회수의 변화만 보여 드려요.</p></div>
      ${trafficCardHtml(info)}`;
  }
  return `<div class="card"><h2 class="section-title">지금 흐름</h2>
    <p class="flow-label">${esc(flowLabel(sig))}${estTag(sig)}</p>${facts ? `<p class="note">${esc(facts)}</p>` : ''}${earlier}${reuploadNote(post, twin)}
    <p class="note muted">${esc(PLATFORM_NAME[info.platform])}은 어디서 들어왔는지 알려 주지 않아요. 올린 지 하루가 지나도 조회가 계속 늘면 추천으로 퍼지는 것으로 봐요(추정).</p></div>`;
}

// 유튜브 유입 경로. 아직 숫자가 없으면 저장된 연결의 권한을 보고 언제부터 보일지 알린다.
const YT_ANALYTICS_SCOPE = 'https://www.googleapis.com/auth/yt-analytics.readonly';
function trafficCardHtml(info) {
  const t = info.traffic;
  let body;
  if (t?.sources.length) {
    body = `<ul class="traffic">${t.sources.map((x) => `<li><span>${esc(trafficName(x.source))}</span><b class="num">${fmt(x.views)}회</b></li>`).join('')}</ul>
      <p class="note">유튜브 분석 기준, 게시일부터 ${esc(shortDate(t.date))}까지 누적이에요. 최근 며칠은 유튜브가 아직 집계하지 않아 빠질 수 있어요.</p>`;
  } else {
    const allowed = state.data.tokens.find((x) => x.platform === 'youtube')?.scopes?.includes(YT_ANALYTICS_SCOPE);
    body = allowed
      ? '<p class="note">분석 권한이 있어요. 다음 날 아침 6시 수집부터 보여요. 유튜브가 집계하는 데 하루 이틀 걸려서 갓 올린 영상은 조금 늦게 보일 수 있어요.</p>'
      : '<p class="note">12월 20일 이후 분석 권한을 허용하면 보여요. 지금 유튜브 연결에는 분석 권한이 없어요. 평균 시청 시간도 그때부터 함께 보여요.</p>';
  }
  return `<div class="card"><h2 class="section-title">유입 경로</h2>${body}</div>`;
}

// 플랫폼이 주는 알고리즘 지표와, 주지 않아서 비어 있는 지표를 함께 알린다(공식 문서 기준).
function signalNotesHtml(ds, post, info) {
  const notes = [];
  if (post.platform === 'instagram') {
    if (info.skipRate != null) notes.push('넘김 비율은 릴스를 처음 3초 안에 넘긴 비율이에요. 인스타그램이 추정해서 주는 값이에요.');
    if (post.format === 'reel') notes.push('이 글을 보고 팔로우한 수는 인스타그램이 피드 글에만 주고 릴스에는 주지 않아요.');
    const split = reachSplit(ds);
    notes.push(split
      ? `팔로워·비팔로워 도달은 인스타그램이 글별로 주지 않아서 계정 전체 값만 있어요. ${shortDate(addDays(split.date, -1))} 하루 팔로워 ${fmt(split.row.reach_followers)}명 · 비팔로워 ${fmt(split.row.reach_non_followers)}명.`
      : '팔로워·비팔로워 도달은 인스타그램이 글별로 주지 않아서 계정 전체 값만 받아요.');
  }
  if (post.platform === 'threads') notes.push('쓰레드는 글별 팔로우 수와 팔로워·비팔로워 도달을 주지 않아요.');
  return notes.map((n) => `<p class="note muted">${esc(n)}</p>`).join('');
}

function statsHtml(p) {
  return `<div class="stats num">
    <span>조회 <b>${fmt(p.views)}</b> ${p.viewsChange != null ? deltaHtml(p.viewsChange) : ''}</span>
    <span>좋아요 <b>${fmt(p.likes)}</b></span>
    <span>댓글 <b>${fmt(p.comments)}</b></span>
    ${NO_SHARES.has(p.platform) ? '' : `<span>공유 <b>${fmt(p.shares)}</b></span>`}
    ${p.saves == null ? '' : `<span>저장 <b>${fmt(p.saves)}</b></span>`}
  </div>`;
}

// 게시 후 24시간 무렵 받은 조회수. 계산하지 않은 원래 값이라 받은 시각을 함께 적는다.
function firstDayHtml(p) {
  if (p.firstDay) {
    return `<div class="first-day">게시 후 24시간 <b class="num">${fmt(p.firstDay.views)}</b> <small class="muted">${esc(whenKorean(p.firstDay.at))} 기록</small></div>`;
  }
  const hours = Math.floor((Date.now() - Date.parse(p.publishedAt)) / 3_600_000);
  const text = hours < 25
    ? `게시 후 ${hours}시간째 · 24시간 기록은 ${hours < 24 ? `${24 - hours}시간 뒤` : '곧'}`
    : '24시간 기록 없음';
  return `<div class="first-day muted">${text}</div>`;
}

function multipleBadge(m) {
  if (!m) return '';
  return `<span class="badge${m.value >= 1.5 ? ' up' : ''}">평소의 ${times(m.value)}</span>`;
}

function renderPosts() {
  const { ds } = state.data;
  const selected = selectedPlatform(ds);
  const byViews = rankPosts(ds, state.windowDays).filter((p) => !selected || p.platform === selected);
  const firstDayMode = state.sort === 'firstDay';
  const ranked = firstDayMode ? sortByFirstDay(byViews) : byViews;
  const scope = selected ? `${PLATFORM_NAME[selected]} ` : '';
  const seg = [7, 30, 90].map((d) => `<button type="button" data-window="${d}" aria-pressed="${d === state.windowDays}">${d}일</button>`).join('');
  const sortSeg = [['views', '조회수 순'], ['firstDay', '24시간 조회수 순']]
    .map(([id, label]) => `<button type="button" data-sort="${id}" aria-pressed="${id === state.sort}">${label}</button>`).join('');
  const items = ranked.map((p, i) => `
    <button type="button" class="card post" data-post="${p.id}">
      <div class="rank num">${i + 1}</div>
      <div>
        <div class="meta"><span class="dot ${p.platform}"></span>${esc(PLATFORM_NAME[p.platform])} · ${esc(FORMAT_LABEL[p.format] ?? p.format)} · ${esc(ageKorean(p.publishedAt))}${multipleBadge(p.multiple)}</div>
        <div class="title">${esc(p.title || '(제목 없음)')}</div>
        ${signalLineHtml(p)}
        ${statsHtml(p)}
        ${firstDayMode ? firstDayHtml(p) : ''}
      </div>
    </button>`).join('');
  const hint = firstDayMode
    ? '<p class="note hint">게시하고 24시간 무렵에 받은 조회수 그대로예요. 시간별 기록이 30일 뒤 지워져서 최근 30일 글만 있어요.</p>'
    : ranked.some((p) => !NO_MULTIPLE_PLATFORMS.includes(p.platform)) && ranked.every((p) => !p.multiple)
      ? `<p class="note hint">"평소의 몇 배" 표시는 같은 플랫폼 게시글이 ${MIN_PEERS + 1}개 이상 모이면 보여요.</p>` : '';
  const gone = ds.gonePosts
    .filter((p) => !selected || p.platform === selected)
    .sort((a, b) => Date.parse(b.gone_at) - Date.parse(a.gone_at))
    .map((p) => postRow(ds, p));
  const goneHtml = gone.length ? `
    <details class="card gone-list">
      <summary>삭제되거나 비공개된 글 ${gone.length}개 <small class="muted">순위·합계에서 뺐어요</small></summary>
      ${gone.map((p) => `
        <button type="button" class="gone-item" data-post="${p.id}">
          <div class="meta"><span class="dot ${p.platform}"></span>${esc(PLATFORM_NAME[p.platform])} · ${esc(whenKorean(p.goneAt))}부터 안 보임</div>
          <div class="title">${esc(p.title || '(제목 없음)')}</div>
          <div class="muted">마지막 기록 조회 ${fmt(p.views)}회</div>
          ${p.purgeAt ? `<div class="muted purge-when">${esc(whenKorean(p.purgeAt))}에 기록을 지워요 (유튜브 정책)</div>` : ''}
        </button>`).join('')}
    </details>` : '';
  const purges = (state.data.purges ?? []).filter((r) => !selected || r.platform === selected);
  const purgeHtml = purges.length ? `
    <details class="card gone-list">
      <summary>정책에 따라 지운 기록 ${purges.length}건</summary>
      ${purges.map((r) => `
        <div class="gone-item">
          <div class="meta"><span class="dot ${r.platform}"></span>${esc(whenKorean(r.purged_at))} 지움 · ${esc(whenKorean(r.gone_at))}부터 안 보이던 ${esc(PLATFORM_NAME[r.platform])} 글(번호 ${r.post_id})</div>
          <div class="muted">정보 ${r.post_rows}줄, 날짜별 ${r.daily_rows}줄, 시간별 ${r.hourly_rows}줄${r.traffic_rows ? `, 유입 경로 ${r.traffic_rows}줄` : ''}</div>
        </div>`).join('')}
    </details>` : '';
  app.innerHTML = `
    <header class="top"><div><h1>게시글 순위</h1><div class="sub">${selected ? `${esc(scope)}게시글만` : '플랫폼 구분 없이'} ${firstDayMode ? '게시 후 24시간 조회수 순' : '조회수 순'} · 누르면 자세히</div></div></header>
    ${filterHtml(ds)}
    <div class="segmented" role="group" aria-label="기간">${seg}</div>
    <div class="segmented" role="group" aria-label="정렬">${sortSeg}</div>
    ${hint}
    ${items || `<p class="center muted">최근 ${state.windowDays}일 안에 올린 ${esc(scope)}게시글이 없습니다.</p>`}
    ${goneHtml}${purgeHtml}`;
}

function multipleCardHtml(post, m) {
  if (NO_MULTIPLE_PLATFORMS.includes(post.platform)) return '';
  const name = PLATFORM_NAME[post.platform];
  if (!m) {
    return `<div class="card"><h2 class="section-title">평소 대비</h2>
      <p class="note">같은 ${esc(name)} 게시글이 ${MIN_PEERS + 1}개 이상 모이면 보여요.</p></div>`;
  }
  const basis = m.basis === 'same-age'
    ? `올린 지 ${m.age}일째끼리 비교했어요. 같은 ${esc(name)} 게시글 ${m.peers}개의 평균은 ${fmt(Math.round(m.average))}회예요.`
    : `이 글보다 오래 올라가 있던 ${esc(name)} 게시글 ${m.peers}개의 현재 평균(${fmt(Math.round(m.average))}회)과 비교했어요. 새 글은 배율이 낮게 나올 수 있어요.`;
  return `<div class="card"><h2 class="section-title">평소 대비</h2>
    <p class="big-figure">평소의 <b>${times(m.value)}</b></p><p class="note">${basis}</p></div>`;
}

function hourLabel(h) {
  return h < 24 ? `${h}시간` : `${Math.floor(h / 24)}일 ${h % 24}시간`;
}

async function loadHourly(postId) {
  state.hourly.set(postId, { loading: true });
  const { data, error } = await db.from('post_hourly').select('captured_at, views')
    .eq('post_id', postId).order('captured_at').limit(1000);
  state.hourly.set(postId, error ? { error: error.message } : { rows: data });
  // 비교용 짝 글의 기록일 수도 있어서, 상세 화면이 열려 있으면 다시 그린다.
  if (state.detail != null) render();
}

// 짝 글(같은 제목의 예전 글이나 다시 올린 글)을 비교 선으로 붙일 때의 이름.
function twinLabel(post, twin) {
  const unit = post.platform === 'youtube' ? '영상' : '글';
  return { own: `이 ${unit}`, twin: twin.gone_at ? `이전 ${unit}(삭제됨)` : `다시 올린 ${unit}` };
}

function compareNote(post, twin) {
  const names = twinLabel(post, twin);
  return `<div class="legend"><span><i class="key k-${post.platform}"></i>${esc(names.own)}</span><span><i class="key k-compare"></i>${esc(names.twin)}</span></div>
    <p class="note">${esc(names.twin)}과 게시 후 같은 시점끼리 나란히 보여 줘요. ${esc(PLATFORM_NAME[post.platform])}가 준 조회수 그대로예요.</p>`;
}

// 게시 후 처음 7일의 시간별 누적 조회수. 시간 기록이 지워진(30일 지난) 글에는 보여 주지 않는다.
function hourlyCardHtml(post, twin) {
  const age = Date.now() - Date.parse(post.published_at);
  if (age > HOURLY_KEEP_DAYS * DAY_MS) return '';
  const firstDay = post.firstDay
    ? `<p class="note">게시 후 24시간 조회수 <b class="num">${fmt(post.firstDay.views)}</b> (${esc(whenKorean(post.firstDay.at))} 기록)</p>` : '';
  const head = `<h2 class="section-title">시간별 상승 <small class="muted">게시 후 ${HOURLY_DAYS}일 동안 1시간마다</small></h2>${firstDay}`;
  const cached = state.hourly.get(post.id);
  if (!cached) loadHourly(post.id);
  const twinCached = twin ? state.hourly.get(twin.id) : null;
  if (twin && !twinCached) loadHourly(twin.id);
  if (!cached || cached.loading) return `<div class="card">${head}<p class="note">불러오는 중…</p></div>`;
  if (cached.error) return `<div class="card">${head}<p class="note">불러오지 못했어요: ${esc(cached.error)}</p></div>`;

  const curve = hourlyCurve(post, cached.rows);
  const twinCurve = twinCached?.rows ? hourlyCurve(twin, twinCached.rows) : [];
  if (curve.length < 2 && twinCurve.length < 2) {
    const note = curve.length === 0 && age > HOURLY_DAYS * DAY_MS
      ? '이 글은 1시간 수집을 시작하기 전에 7일이 지나서 시간별 기록이 없어요.'
      : `시간별 곡선은 다음 수집부터 보여요. 1시간마다 기록이 하나씩 쌓여요.${curve.length ? ` 지금은 게시 후 ${hourLabel(curve[0].hour)}째 기록 하나뿐이에요.` : ''}`;
    return `<div class="card">${head}<p class="note">${esc(note)}</p></div>`;
  }
  const rebound = findRebound(curve.map((p) => ({ t: p.hour, views: p.views, at: p.at })), FLOW.STALL_HOURS, FLOW.REBOUND_HOURS);
  const reboundNote = rebound ? `<p class="note">멈췄다가 다시 오른 때: <b>${esc(reboundText(rebound, 'hour'))}</b></p>` : '';
  const byHour = new Map(curve.map((p) => [String(p.hour), p]));
  const twinByHour = new Map(twinCurve.map((p) => [String(p.hour), p]));
  const hours = [...curve, ...twinCurve].map((p) => p.hour);
  const first = Math.min(...hours);
  const keys = Array.from({ length: Math.max(...hours) - first + 1 }, (_, i) => String(first + i));
  const names = twinCurve.length ? twinLabel(post, twin) : { own: '조회수' };
  const series = [{ name: names.own, cls: post.platform, values: keys.map((k) => byHour.get(k)?.views ?? null) }];
  if (twinCurve.length) series.push({ name: names.twin, cls: 'compare', values: keys.map((k) => twinByHour.get(k)?.views ?? null) });
  pendingCharts.push({
    slot: 'hourly',
    spec: {
      title: '게시 후 시간별 누적 조회수',
      keys,
      series,
      axisLabel: (k) => hourLabel(Number(k)),
      readoutLabel: (k) => `게시 후 ${hourLabel(Number(k))}째${byHour.get(k) ? ` (${whenKorean(byHour.get(k).at)})` : ''}`,
      fmt,
      zeroBased: true,
    },
  });
  const shownHours = [...new Set(hours)].sort((a, b) => b - a);
  const twinHead = twinCurve.length ? `<th>${esc(names.twin)}</th>` : '';
  const rows = shownHours.map((h) => {
    const own = byHour.get(String(h));
    const label = own ? `${hourLabel(h)}째 (${whenKorean(own.at)})` : `${hourLabel(h)}째`;
    const twinCell = twinCurve.length ? `<td class="num">${fmt(twinByHour.get(String(h))?.views ?? null)}</td>` : '';
    return `<tr><td>${esc(label)}</td><td class="num">${fmt(own?.views ?? null)}</td>${twinCell}</tr>`;
  }).join('');
  return `<div class="card">${head}${twinCurve.length ? compareNote(post, twin) : ''}${reboundNote}<div class="chart" data-chart="hourly"></div>
    <details class="table-view"><summary>숫자로 보기</summary><table><thead><tr><th>게시 후</th><th>${esc(twinCurve.length ? names.own : '누적 조회수')}</th>${twinHead}</tr></thead><tbody>${rows}</tbody></table></details></div>`;
}

function goneCardHtml(post, info) {
  const purge = info.purgeAt
    ? `<p class="note purge-when">유튜브 정책상 삭제된 영상 기록은 30일까지만 둘 수 있어서, ${esc(whenKorean(info.purgeAt))}에 이 기록을 지워요. 3일 전에 알림으로도 알려 드려요.</p>` : '';
  return `<div class="card gone-note"><h2 class="section-title">${esc(PLATFORM_NAME[post.platform])}에서 더 이상 보이지 않아요</h2>
    <p class="note">${esc(whenKorean(post.gone_at))} 수집부터 보이지 않았어요(삭제 또는 비공개). 이 화면의 숫자는 그 전까지 받은 기록이에요. 순위와 합계에서는 뺐고, 다시 보이면 자동으로 돌아와요.</p>${purge}</div>`;
}

function renderDetail(id) {
  const { ds } = state.data;
  const post = ds.posts.find((p) => p.id === id) ?? ds.gonePosts.find((p) => p.id === id);
  if (!post) {
    state.detail = null;
    renderPosts();
    return;
  }
  const info = postRow(ds, post);
  const twin = twinOf(ds, post);
  const curve = growthCurve(post);
  const known = curve.filter((p) => p.views != null);
  const twinKnown = twin ? growthCurve(twin).filter((p) => p.views != null) : [];

  let growth;
  if (known.length < 2 && twinKnown.length < 2) {
    growth = `<p class="note">성장 곡선은 며칠 뒤부터 보여요. 매일 아침 기록이 하나씩 쌓여요.${known.length ? ` 지금은 ${known[0].age === 0 ? '게시한 날' : `게시 후 ${known[0].age}일째`} 기록 하나뿐이에요.` : ''}</p>`;
  } else {
    const ages = [...known, ...twinKnown].map((p) => p.age);
    const first = Math.min(...ages);
    const last = Math.max(...ages);
    const keys = Array.from({ length: last - first + 1 }, (_, i) => String(first + i));
    const byAge = new Map(curve.map((p) => [String(p.age), p]));
    const twinByAge = new Map(twinKnown.map((p) => [String(p.age), p]));
    const names = twinKnown.length ? twinLabel(post, twin) : { own: '조회수' };
    const series = [{ name: names.own, cls: post.platform, values: keys.map((k) => byAge.get(k)?.views ?? null) }];
    if (twinKnown.length) series.push({ name: names.twin, cls: 'compare', values: keys.map((k) => twinByAge.get(k)?.views ?? null) });
    pendingCharts.push({
      slot: 'growth',
      spec: {
        title: '게시 후 날짜별 누적 조회수',
        keys,
        series,
        axisLabel: (k) => (k === '0' ? '게시일' : `${k}일째`),
        readoutLabel: (k) => `게시 후 ${k}일째${byAge.get(k) ? ` (${shortDate(byAge.get(k).date)})` : ''}`,
        fmt,
        zeroBased: true,
      },
    });
    const twinCol = twinKnown.length > 0;
    const rows = [...new Set(ages)].sort((a, b) => b - a).map((age) => {
      const own = byAge.get(String(age));
      const label = own?.views != null ? `${age}일째 (${shortDate(own.date)})` : `${age}일째`;
      const twinCell = twinCol ? `<td class="num">${fmt(twinByAge.get(String(age))?.views ?? null)}</td>` : '';
      return `<tr><td>${esc(label)}</td><td class="num">${fmt(own?.views ?? null)}</td>${twinCell}</tr>`;
    }).join('');
    growth = `${twinCol ? compareNote(post, twin) : ''}<div class="chart" data-chart="growth"></div>
      <details class="table-view"><summary>숫자로 보기</summary><table><thead><tr><th>게시 후</th><th>${esc(twinCol ? names.own : '누적 조회수')}</th>${twinCol ? `<th>${esc(names.twin)}</th>` : ''}</tr></thead><tbody>${rows}</tbody></table></details>`;
  }

  const stat = (label, value, extra = '') => `<div class="stat"><small class="muted">${label}</small><b>${fmt(value)}</b>${extra}</div>`;
  app.innerHTML = `
    <header class="top detail-top">
      <button type="button" class="back" data-action="back">‹ 게시글</button>
    </header>
    <div class="card">
      <div class="meta"><span class="dot ${post.platform}"></span>${esc(PLATFORM_NAME[post.platform])} · ${esc(FORMAT_LABEL[post.format] ?? post.format)} · ${esc(whenKorean(post.published_at))} 게시</div>
      <h1 class="detail-title">${esc(post.title || '(제목 없음)')}</h1>
      <div class="stat-grid">
        ${stat('조회수', info.views, info.viewsChange != null ? `<span class="delta">하루 ${deltaHtml(info.viewsChange)}</span>` : '')}
        ${stat('좋아요', info.likes)}
        ${stat('댓글', info.comments)}
        ${NO_SHARES.has(post.platform) ? '' : stat('공유', info.shares)}
        ${info.saves == null ? '' : stat('저장', info.saves)}
        ${info.reach == null ? '' : stat('도달', info.reach)}
        ${info.avgWatchMs == null ? '' : `<div class="stat"><small class="muted">평균 시청</small><b>${(info.avgWatchMs / 1000).toFixed(1)}초</b></div>`}
        ${info.avgViewPct == null ? '' : `<div class="stat"><small class="muted">평균 시청 비율</small><b>${Number(info.avgViewPct).toFixed(1)}%</b></div>`}
        ${info.skipRate == null ? '' : `<div class="stat"><small class="muted">넘김 비율</small><b>${Number(info.skipRate).toFixed(1)}%</b><span class="est">추정</span></div>`}
        ${info.follows == null ? '' : stat('이 글로 팔로우', info.follows)}
        ${info.profileVisits == null ? '' : stat('프로필 방문', info.profileVisits)}
      </div>
      ${post.gone_at ? '' : signalNotesHtml(ds, post, info)}
      ${post.gone_at ? '' : `<a class="open-link" href="${esc(post.url)}" target="_blank" rel="noopener noreferrer">원본 게시글 열기 ↗</a>`}
    </div>
    ${post.gone_at ? goneCardHtml(post, info) : flowCardHtml(info, post, twin)}
    ${hourlyCardHtml(post, twin)}
    ${post.gone_at ? '' : multipleCardHtml(post, info.multiple)}
    <div class="card"><h2 class="section-title">성장 곡선 <small class="muted">게시 후 날짜별 누적 조회수</small></h2>${growth}</div>`;
}

// ---------- 추이 ----------
function trendCardHtml({ slot, title, platforms, rowsById, field, unit, wait }) {
  const keys = rowsById[platforms[0]].map((r) => r.key);
  const series = platforms.map((id) => ({ name: PLATFORM_NAME[id], cls: id, values: rowsById[id].map((r) => r[field]) }));
  const firstIdx = Math.min(...series.map((s) => { const i = s.values.findIndex((v) => v != null); return i < 0 ? Infinity : i; }));
  const maxKnown = Math.max(...series.map((s) => s.values.filter((v) => v != null).length));
  if (maxKnown < 2) {
    return `<div class="card"><h2 class="section-title">${esc(title)}</h2><p class="note">${esc(wait)}</p></div>`;
  }
  const from = Math.min(firstIdx, keys.length - 2);
  const shownKeys = keys.slice(from);
  const shown = series.map((s) => ({ ...s, values: s.values.slice(from) }));
  const partial = new Set(rowsById[platforms[0]].filter((r) => r.partial).map((r) => r.key));
  const readoutLabel = (k) => (unit === 'day' ? shortDate(k) : `${shortDate(k)} 주${partial.has(k) ? ' (진행 중)' : ''}`);
  pendingCharts.push({
    slot,
    spec: { title, keys: shownKeys, series: shown, axisLabel: slashDate, readoutLabel, fmt, zeroBased: field === 'views' },
  });
  const legend = shown.length > 1
    ? `<div class="legend">${shown.map((s) => `<span><i class="key k-${s.cls}"></i>${esc(s.name)}${s.values.some((v) => v != null) ? '' : ' (기록 쌓는 중)'}</span>`).join('')}</div>`
    : '';
  const head = `<tr><th>${unit === 'day' ? '날짜' : '주 (월요일)'}</th>${shown.map((s) => `<th>${esc(s.name)}</th>`).join('')}</tr>`;
  const rows = shownKeys.map((k, i) => `<tr><td>${esc(readoutLabel(k))}</td>${shown.map((s) => `<td class="num">${fmt(s.values[i])}</td>`).join('')}</tr>`).reverse().join('');
  const partialNote = field === 'views' && partial.has(shownKeys.at(-1))
    ? '<p class="note chart-note">마지막 주는 아직 진행 중이라 작게 나와요.</p>' : '';
  return `<div class="card"><h2 class="section-title">${esc(title)}</h2>${legend}
    <div class="chart" data-chart="${slot}"></div>${partialNote}
    <details class="table-view"><summary>숫자로 보기</summary><table><thead>${head}</thead><tbody>${rows}</tbody></table></details></div>`;
}

function renderTrend() {
  const { ds } = state.data;
  const selected = selectedPlatform(ds);
  const s = summarize(ds);
  const platforms = selected ? [selected] : s.rows.map((r) => r.platform);
  const unit = state.trendUnit;
  const seg = [['day', '일별'], ['week', '주별']]
    .map(([u, label]) => `<button type="button" data-unit="${u}" aria-pressed="${u === unit}">${label}</button>`).join('');
  const header = `<header class="top"><div><h1>추이</h1><div class="sub">${unit === 'day' ? '최근 30일, 하루 단위' : '최근 12주, 월요일부터 한 주'}</div></div></header>`;
  if (!platforms.length) {
    app.innerHTML = `${header}${filterHtml(ds)}<div class="card"><p class="note">아직 기록이 없어요.</p></div>`;
    return;
  }
  const rowsById = Object.fromEntries(platforms.map((id) => [id, trendSeries(ds, id, s.endDate, unit)]));
  const followerTitle = selected ? FOLLOWER_WORD[selected] : '팔로워·구독자';
  const viewsWait = unit === 'day'
    ? '조회수 그래프는 며칠 뒤부터 보여요. 하루 조회수가 이틀 이상 쌓이면 선이 그려져요.'
    : '주별 조회수 그래프는 2주 뒤부터 보여요. 한 주 내내 기록이 있어야 그 주 합계가 나와요.';
  const followersWait = unit === 'day'
    ? `${followerTitle} 그래프는 ${waitText(Math.max(1, 2 - s.daysCollected))} 보여요. 매일 아침 기록이 하나씩 쌓여요.`
    : `주별 ${followerTitle} 그래프는 다음 주부터 보여요.`;
  app.innerHTML = `${header}
    ${filterHtml(ds)}
    <div class="segmented" role="group" aria-label="단위">${seg}</div>
    ${trendCardHtml({ slot: 'views', title: unit === 'day' ? '하루 조회수' : '주간 조회수', platforms, rowsById, field: 'views', unit, wait: viewsWait })}
    ${trendCardHtml({ slot: 'followers', title: followerTitle, platforms, rowsById, field: 'followers', unit, wait: followersWait })}`;
}

// ---------- 로그인 ----------
function renderLogin(message = '') {
  tabs.hidden = true;
  app.innerHTML = `
    <form class="login">
      <h1>SNS 분석</h1>
      <input name="email" type="email" autocomplete="username" placeholder="이메일" required>
      <input name="password" type="password" autocomplete="current-password" placeholder="비밀번호" required>
      <button type="submit">로그인</button>
      <p class="error" role="alert">${esc(message)}</p>
    </form>`;
  app.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = new FormData(e.target);
    e.target.querySelector('button').disabled = true;
    const { error } = await db.auth.signInWithPassword({ email: form.get('email'), password: form.get('password') });
    if (error) renderLogin(error.message === 'Invalid login credentials' ? '이메일 또는 비밀번호가 맞지 않습니다.' : error.message);
  });
}

// ---------- 화면 전환 ----------
function render() {
  tabs.hidden = false;
  for (const b of tabs.querySelectorAll('button')) {
    if (b.dataset.tab === state.tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  pendingCharts = [];
  if (state.tab === 'posts' && state.detail != null) renderDetail(state.detail);
  else ({ home: renderHome, posts: renderPosts, trend: renderTrend })[state.tab]();
  for (const { slot, spec } of pendingCharts) {
    const host = app.querySelector(`[data-chart="${slot}"]`);
    if (host) mountLineChart(host, spec);
  }
  if (app.querySelector('#push-card')) refreshPushCard();
}

function closeDetail() {
  state.detail = null;
  render();
}

tabs.addEventListener('click', (e) => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (!tab || !state.data) return;
  if (state.detail != null) history.replaceState(null, '');
  state.tab = tab;
  state.detail = null;
  render();
  window.scrollTo(0, 0);
});

app.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action], [data-window], [data-sort], [data-platform], [data-unit], [data-post]');
  if (!el || el.disabled) return;
  if (el.dataset.platform !== undefined) {
    // 같은 플랫폼을 다시 누르거나 "전체"를 누르면 합계로
    const id = el.dataset.platform || null;
    state.platform = state.platform === id ? null : id;
    render();
  } else if (el.dataset.window) {
    state.windowDays = Number(el.dataset.window);
    render();
  } else if (el.dataset.sort) {
    state.sort = el.dataset.sort;
    render();
  } else if (el.dataset.unit) {
    state.trendUnit = el.dataset.unit;
    render();
  } else if (el.dataset.post) {
    state.detail = Number(el.dataset.post);
    // 휴대폰의 뒤로 가기로 목록에 돌아올 수 있게 기록을 하나 남긴다.
    history.pushState({ detail: state.detail }, '');
    render();
    window.scrollTo(0, 0);
  } else if (el.dataset.action === 'back') {
    if (history.state?.detail != null) history.back();
    else closeDetail();
  } else if (el.dataset.action === 'collect') {
    await collectNow();
  } else if (el.dataset.action === 'push-on' || el.dataset.action === 'push-test') {
    // 아이폰은 누른 직후에만 알림 허락 창을 띄우므로 구독 요청을 기다림 없이 바로 시작한다.
    const work = el.dataset.action === 'push-on' ? enablePush() : sendTestPush();
    push.busy = true;
    push.message = '';
    paintPushCard();
    await work;
    push.busy = false;
    paintPushCard();
  } else if (el.dataset.action === 'logout') {
    await db.auth.signOut();
  }
});

window.addEventListener('popstate', () => {
  if (state.detail != null && state.data) closeDetail();
});

// 화면을 돌리거나 폭이 바뀌면 그래프를 새 폭으로 다시 그린다.
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.data && (state.tab === 'trend' || state.detail != null)) render(); }, 200);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.data && Date.now() - state.loadedAt > REFRESH_AFTER_MS) refresh();
});

let signedIn = false;
db.auth.onAuthStateChange((event, session) => {
  if (session && !signedIn) {
    signedIn = true;
    setTimeout(refresh, 0);
  } else if (!session) {
    signedIn = false;
    state.data = null;
    renderLogin();
  }
});
