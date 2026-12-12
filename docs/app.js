import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config.js';
import { addDays, buildDataset, collectionHealth, koreaToday, PLATFORMS, rankPosts, summarize } from './metrics.js';

const db = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
const app = document.getElementById('app');
const tabs = document.getElementById('tabs');

const FORMAT_LABEL = { video: '영상', short: '쇼츠', reel: '릴스', photo: '사진', carousel: '여러 장', text: '글' };
const PLATFORM_NAME = Object.fromEntries(PLATFORMS.map((p) => [p.id, p.name]));
const REFRESH_AFTER_MS = 5 * 60_000;
const TOKEN_WARN_DAYS = 7;
// 로그인한 소유자만 연결을 시작할 수 있다. 플랫폼 로그인을 거쳐 토큰이 서버 비밀 저장소에 바로 저장된다.
const CONNECT_URL = { instagram: `${SUPABASE_URL}/functions/v1/collect/instagram/connect` };

// platform: null이면 전체, 아니면 그 플랫폼만 (홈 카드와 게시글 화면이 같이 씀)
const state = { tab: 'home', windowDays: 7, platform: null, data: null, loadedAt: 0 };

// ---------- 표시 형식 ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const compact = new Intl.NumberFormat('ko-KR', { notation: 'compact', maximumFractionDigits: 1 });
const fmt = (n) => (n == null ? '–' : Math.abs(n) < 10_000 ? n.toLocaleString('ko-KR') : compact.format(n));
const dateTime = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const shortDate = (iso) => { const [, m, d] = iso.split('-'); return `${Number(m)}월 ${Number(d)}일`; };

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
async function load() {
  const since = addDays(koreaToday(), -16);
  const postsSince = new Date(Date.now() - 106 * 86_400_000).toISOString();
  const [accounts, posts, runs, tokens] = await Promise.all([
    db.from('account_daily').select('platform, snapshot_date, followers, total_views, views_day, collected_at').gte('snapshot_date', since),
    db.from('posts')
      .select('id, platform, title, url, format, published_at, post_daily(snapshot_date, views, likes, comments, shares)')
      .gte('published_at', postsSince)
      .gte('post_daily.snapshot_date', since),
    db.from('collection_runs').select('platform, status, started_at, finished_at, error').order('started_at', { ascending: false }).limit(60),
    db.from('token_status').select('platform, expires_at'),
  ]);
  const failed = [accounts, posts, runs, tokens].find((r) => r.error);
  if (failed) throw new Error(failed.error.message);
  state.data = {
    ds: buildDataset({ accountRows: accounts.data, postRows: posts.data }),
    runs: runs.data,
    tokens: tokens.data,
  };
  state.loadedAt = Date.now();
}

async function refresh() {
  app.innerHTML = '<p class="center muted">불러오는 중…</p>';
  try {
    await load();
    render();
  } catch (e) {
    app.innerHTML = `<div class="warn">불러오지 못했습니다: ${esc(e.message)}</div>`;
  }
}

// ---------- 플랫폼 필터 ----------
// 기록이 하나라도 있는 플랫폼만 고를 수 있다.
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
function verdictHtml(s) {
  const t = s.total;
  if (t.viewsChange != null) {
    const pct = t.viewsPrev7 ? Math.round((t.viewsChange / t.viewsPrev7) * 100) : null;
    if (t.viewsChange > 0) return `<p class="verdict up">지난주보다 조회수가 ${pct != null ? `${pct}% ` : ''}늘었어요</p>`;
    if (t.viewsChange < 0) return `<p class="verdict down">지난주보다 조회수가 ${pct != null ? `${Math.abs(pct)}% ` : ''}줄었어요</p>`;
    return '<p class="verdict">지난주와 조회수가 같아요</p>';
  }
  const followerWait = Math.max(0, 8 - s.daysCollected);
  const viewWait = Math.max(0, 15 - s.daysCollected);
  const notes = [
    followerWait ? `팔로워 비교는 ${followerWait}일 뒤부터 나와요.` : '',
    viewWait ? `조회수 지난주 비교는 ${viewWait}일 뒤부터 나와요.` : '수집이 빠진 날이 있어 조회수 비교를 잠시 할 수 없어요.',
  ].filter(Boolean).join(' ');
  return `<p class="verdict">기록을 쌓는 중이에요 (${s.daysCollected}일째)</p><p class="note">${notes}</p>`;
}

const connectLink = (platform, label) =>
  CONNECT_URL[platform] ? `<button type="button" class="connect" data-connect="${platform}">${label}</button>` : '';

async function startConnect(platform, button) {
  button.disabled = true;
  button.textContent = '여는 중…';
  try {
    const { data: { session } } = await db.auth.getSession();
    const res = await fetch(CONNECT_URL[platform], { method: 'POST', headers: { Authorization: `Bearer ${session?.access_token ?? ''}` } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.url) throw new Error(body.error ?? `응답 ${res.status}`);
    location.assign(body.url);
  } catch (e) {
    button.disabled = false;
    button.textContent = '연결하기';
    app.insertAdjacentHTML('afterbegin', `<div class="warn">연결을 시작하지 못했습니다: ${esc(e.message)}</div>`);
    window.scrollTo(0, 0);
  }
}

// 메타 토큰은 수집기가 자동 갱신한다. 갱신이 계속 실패해 만료가 다가오면 알린다.
function tokenWarnings(tokens) {
  return tokens.map((t) => {
    const days = Math.floor((Date.parse(t.expires_at) - Date.now()) / 86_400_000);
    if (days >= TOKEN_WARN_DAYS) return '';
    const name = PLATFORM_NAME[t.platform];
    const label = days < 0 ? `${name} 연결이 만료됐어요` : `${name} 연결이 ${days === 0 ? '오늘' : `${days}일 뒤`} 만료돼요`;
    return `<div class="warn"><b>⚠ ${esc(label)}</b><p>자동 갱신이 되지 않고 있어요. ${connectLink(t.platform, '다시 연결하기')}</p></div>`;
  }).join('');
}

function healthHtml(health) {
  const problems = health.filter((h) => ['failed', 'stale', 'partial'].includes(h.state));
  const connected = health.filter((h) => h.state !== 'none');
  const lastAt = connected.map((h) => h.lastSuccessAt).filter(Boolean).sort().at(-1);
  const okLine = lastAt ? `<p class="ok-line">마지막 수집 ${esc(whenKorean(lastAt))}</p>` : '';
  if (!problems.length) return okLine;
  return problems.map((h) => {
    const label = { failed: '수집 실패', stale: '하루 넘게 수집 안 됨', partial: '일부만 수집됨' }[h.state];
    const since = h.lastSuccessAt ? `마지막 성공 ${whenKorean(h.lastSuccessAt)}` : '성공한 수집 없음';
    return `<details class="warn"><summary>⚠ ${esc(h.name)} ${label}</summary>
      <p>${esc(since)}</p>${h.error ? `<p>${esc(h.error)}</p>` : ''}
      ${/연결/.test(h.error ?? '') ? `<p>${connectLink(h.platform, '연결하기')}</p>` : ''}</details>`;
  }).join('') + okLine;
}

function renderHome() {
  const { ds, runs, tokens } = state.data;
  const s = summarize(ds);
  const health = collectionHealth(runs);
  const byPlatform = Object.fromEntries(s.rows.map((r) => [r.platform, r]));

  const selected = selectedPlatform(ds);
  const platformRows = health.map((h) => {
    const r = byPlatform[h.platform];
    const on = selected === h.platform;
    const name = `<span class="pname"><span class="dot ${h.platform}"></span>${esc(h.name)}${on ? '<span class="viewing">보는 중</span>' : ''}</span>`;
    if (!r) {
      const status = h.state === 'none' ? '연결 전' : '기록 없음';
      return `<li><div class="prow">${name}<span class="none">${connectLink(h.platform, '연결하기') || status}</span></div></li>`;
    }
    return `<li><button type="button" class="prow" data-platform="${h.platform}" aria-pressed="${on}">${name}
      <span class="metric num"><small class="muted">팔로워</small><b>${fmt(r.followers)}</b>${deltaHtml(r.followersChange)}</span>
      <span class="metric num"><small class="muted">7일 조회</small><b>${fmt(r.views7)}</b>${deltaHtml(r.viewsChange, r.viewsPrev7)}</span></button></li>`;
  }).join('');

  // 카드 수치: 전체면 합계, 플랫폼을 골랐으면 그 플랫폼 줄 (모양이 같다)
  const v = selected ? byPlatform[selected] ?? {} : s.total;
  const prefix = selected ? `${esc(PLATFORM_NAME[selected])} · ` : '';

  const empty = ds.dates.length === 0 && runs.length === 0 && tokens.length === 0;
  const header = `
    <header class="top">
      <div><h1>오늘의 요약</h1><div class="sub">${empty ? '기록 없음' : `${esc(shortDate(s.endDate))} 수집 기준`}</div></div>
      <div><button class="icon-btn" data-action="refresh" aria-label="새로고침">↻</button>
      <button class="icon-btn" data-action="logout">로그아웃</button></div>
    </header>`;
  if (empty) {
    app.innerHTML = `${header}
    <div class="card"><p class="verdict">볼 수 있는 기록이 없어요</p>
      <p class="note">첫 수집 전이거나, 이 계정이 아직 소유자로 등록되지 않았어요.</p></div>`;
    return;
  }

  app.innerHTML = `${header}
    ${tokenWarnings(tokens)}${healthHtml(health)}
    <div class="card">${verdictHtml(s)}</div>
    ${filterHtml(ds)}
    <div class="tiles${selected ? ` picked ${selected}` : ''}">
      <div class="tile"><div class="label">${prefix}최근 7일 조회수</div><div class="value num">${fmt(v.views7)}</div>
        ${v.viewsChange != null ? `<div>지난주보다 ${deltaHtml(v.viewsChange, v.viewsPrev7)}</div>` : '<div class="delta">비교 전</div>'}</div>
      <div class="tile"><div class="label">${selected ? `${prefix}팔로워` : '팔로워 합계'}</div><div class="value num">${fmt(v.followers)}</div>
        ${v.followersChange != null ? `<div>지난주보다 ${deltaHtml(v.followersChange)}</div>` : '<div class="delta">비교 전</div>'}</div>
    </div>
    <div class="card"><h2 class="section-title">플랫폼별 <small class="muted">누르면 위 카드에 그 플랫폼만</small></h2><ul class="platforms">${platformRows}</ul></div>`;
}

// ---------- 게시글 순위 ----------
function renderPosts() {
  const { ds } = state.data;
  const selected = selectedPlatform(ds);
  const ranked = rankPosts(ds, state.windowDays).filter((p) => !selected || p.platform === selected);
  const scope = selected ? `${PLATFORM_NAME[selected]} ` : '';
  const seg = [7, 30, 90].map((d) => `<button type="button" data-window="${d}" aria-pressed="${d === state.windowDays}">${d}일</button>`).join('');
  const items = ranked.map((p, i) => `
    <a class="card post" href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">
      <div class="rank num">${i + 1}</div>
      <div>
        <div class="meta"><span class="dot ${p.platform}"></span>${esc(PLATFORM_NAME[p.platform])} · ${esc(FORMAT_LABEL[p.format] ?? p.format)} · ${esc(ageKorean(p.publishedAt))}</div>
        <div class="title">${esc(p.title || '(제목 없음)')}</div>
        <div class="stats num">
          <span>조회 <b>${fmt(p.views)}</b> ${p.viewsChange != null ? deltaHtml(p.viewsChange) : ''}</span>
          <span>좋아요 <b>${fmt(p.likes)}</b></span>
          <span>댓글 <b>${fmt(p.comments)}</b></span>
          <span>공유 <b>${fmt(p.shares)}</b></span>
        </div>
      </div>
    </a>`).join('');
  app.innerHTML = `
    <header class="top"><div><h1>게시글 순위</h1><div class="sub">${selected ? `${esc(scope)}게시글만` : '플랫폼 구분 없이'} 조회수 순 · ▲는 하루 증가</div></div></header>
    ${filterHtml(ds)}
    <div class="segmented" role="group" aria-label="기간">${seg}</div>
    ${items || `<p class="center muted">최근 ${state.windowDays}일 안에 올린 ${esc(scope)}게시글이 없습니다.</p>`}`;
}

function renderTrend() {
  app.innerHTML = `
    <header class="top"><div><h1>추이</h1></div></header>
    <div class="card"><p class="note">조회수와 팔로워의 일별·주별 그래프는 6단계에서 추가됩니다.</p></div>`;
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
  ({ home: renderHome, posts: renderPosts, trend: renderTrend })[state.tab]();
}

tabs.addEventListener('click', (e) => {
  const tab = e.target.closest('button')?.dataset.tab;
  if (!tab || !state.data) return;
  state.tab = tab;
  render();
  window.scrollTo(0, 0);
});

app.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action], [data-window], [data-platform], [data-connect]');
  if (!el || el.disabled) return;
  if (el.dataset.connect) {
    await startConnect(el.dataset.connect, el);
  } else if (el.dataset.platform !== undefined) {
    // 같은 플랫폼을 다시 누르거나 "전체"를 누르면 합계로
    const id = el.dataset.platform || null;
    state.platform = state.platform === id ? null : id;
    render();
  } else if (el.dataset.window) {
    state.windowDays = Number(el.dataset.window);
    renderPosts();
  } else if (el.dataset.action === 'refresh') {
    await refresh();
  } else if (el.dataset.action === 'logout') {
    await db.auth.signOut();
  }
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
