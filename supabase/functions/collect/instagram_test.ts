// 실행: npx -y deno@latest test supabase/functions/collect/instagram_test.ts
// 메타 API 응답을 흉내 낸 가짜 fetch 로 수집기와 연결 처리를 확인한다(네트워크를 쓰지 않는다).
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert@1';
import { collectInstagram } from './instagram.ts';
import { handleConnect } from './connect.ts';
import type { CollectorContext, StoredToken } from './types.ts';

const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

type Route = (url: URL, init?: RequestInit) => unknown;
function mockFetch(routes: Record<string, Route>) {
  const calls: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.pathname.endsWith(k));
    if (!key) return Promise.resolve(new Response(JSON.stringify({ error: { message: `no route ${url.pathname}`, code: 1 } }), { status: 400 }));
    const body = routes[key](url, init);
    const status = (body as { error?: unknown })?.error ? 400 : 200;
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function ctxWith(token: StoredToken | null) {
  const saved: StoredToken[] = [];
  const ctx: CollectorContext = {
    today: '2026-12-13',
    secret: () => { throw new Error('unused'); },
    loadToken: () => Promise.resolve(token),
    saveToken: (t) => { saved.push(t); return Promise.resolve(); },
  };
  return { ctx, saved };
}

const freshToken = (over: Partial<StoredToken> = {}): StoredToken => ({
  accessToken: 'TOKEN-A', userId: '17840000', username: 'me', scopes: [],
  expiresAt: iso(-55 * DAY), refreshedAt: iso(5 * DAY), ...over,
});

const baseRoutes = (mediaFieldsOk = true): Record<string, Route> => ({
  '/me': () => ({ user_id: '17840000', username: 'me', followers_count: 321 }),
  '/me/insights': (u) => ({ data: [{ name: 'views', period: 'day', total_value: { value: Number(u.searchParams.get('since')) % 1000 } }] }),
  '/me/media': (u) => {
    if (!mediaFieldsOk && u.searchParams.get('fields')!.includes('caption')) {
      return { error: { message: 'Tried accessing nonexisting field (caption)', code: 100 } };
    }
    return {
      data: [
        { id: 'm1', caption: '\n  첫 줄 제목\n둘째 줄', media_type: 'VIDEO', media_product_type: 'REELS', permalink: 'https://instagram.example/p/1', timestamp: iso(1 * DAY), like_count: 10, comments_count: 2 },
        { id: 'm2', media_type: 'CAROUSEL_ALBUM', permalink: 'https://instagram.example/p/2', timestamp: iso(3 * DAY), like_count: 5, comments_count: 0 },
        { id: 'm3', media_type: 'IMAGE', permalink: 'https://instagram.example/p/3', timestamp: iso(200 * DAY), like_count: 1, comments_count: 0 },
      ],
      paging: { cursors: { after: 'c1' } },
    };
  },
  '/m1/insights': () => ({ data: [{ name: 'views', values: [{ value: 900 }] }, { name: 'shares', values: [{ value: 4 }] }] }),
  '/m2/insights': () => ({ error: { message: 'unsupported', code: 10 } }),
});

Deno.test('게시글·계정 값을 Snapshot 으로 바꾸고 90일 넘은 글은 뺀다', async () => {
  const m = mockFetch(baseRoutes());
  try {
    const { ctx, saved } = ctxWith(freshToken());
    const snap = await collectInstagram(ctx);
    assertEquals(saved.length, 0, '갱신 시기가 아니면 저장하지 않음');
    assertEquals(snap.account.followers, 321);
    assertEquals(snap.posts.map((p) => p.externalId), ['m1', 'm2']);
    const [reel, album] = snap.posts;
    assertEquals([reel.format, reel.title, reel.views, reel.shares, reel.likes], ['reel', '첫 줄 제목', 900, 4, 10]);
    assertEquals([album.format, album.title, album.views], ['carousel', null, null]);
    assert(snap.warnings.some((w) => w.includes('게시글 1개의 조회수')));
    // 오늘 줄 = 12/12 KST 하루, 보정 = 12/12 줄(12/11 하루), 12/11 줄(12/10 하루)
    const day = (d: string) => (Date.parse(`${d}T00:00:00+09:00`) / 1000) % 1000;
    assertEquals(snap.account.viewsDay, day('2026-12-12'));
    assertEquals(snap.viewsDayCorrections, [
      { date: '2026-12-12', viewsDay: day('2026-12-11') },
      { date: '2026-12-11', viewsDay: day('2026-12-10') },
    ]);
    const insight = m.calls.find((u) => u.pathname.endsWith('/me/insights'))!;
    assertEquals(Number(insight.searchParams.get('until')) - Number(insight.searchParams.get('since')), 86_400);
  } finally { m.restore(); }
});

Deno.test('캡션 필드가 거부되면 기본 필드로 다시 받고 경고를 남긴다', async () => {
  const m = mockFetch(baseRoutes(false));
  try {
    const { ctx } = ctxWith(freshToken());
    const snap = await collectInstagram(ctx);
    assertEquals(snap.posts.length, 2);
    assert(snap.warnings.some((w) => w.includes('제목 없이')));
  } finally { m.restore(); }
});

Deno.test('만료 50일 전 안쪽이면 갱신해서 저장하고 새 토큰으로 수집한다', async () => {
  const routes = baseRoutes();
  const m = mockFetch({ ...routes, '/refresh_access_token': () => ({ access_token: 'TOKEN-B', token_type: 'bearer', expires_in: 5_184_000 }) });
  try {
    const { ctx, saved } = ctxWith(freshToken({ expiresAt: iso(-40 * DAY), refreshedAt: iso(20 * DAY) }));
    await collectInstagram(ctx);
    assertEquals(saved.length, 1);
    assertEquals(saved[0].accessToken, 'TOKEN-B');
    assert(Math.abs(Date.parse(saved[0].expiresAt) - (Date.now() + 60 * DAY)) < 60_000);
    const after = m.calls.filter((u) => !u.pathname.endsWith('refresh_access_token'));
    assert(after.every((u) => u.searchParams.get('access_token') === 'TOKEN-B'));
  } finally { m.restore(); }
});

Deno.test('갱신이 실패해도 기존 토큰으로 수집하고 경고를 남긴다', async () => {
  const m = mockFetch({ ...baseRoutes(), '/refresh_access_token': () => ({ error: { message: 'boom', code: 190 } }) });
  try {
    const { ctx, saved } = ctxWith(freshToken({ expiresAt: iso(-40 * DAY), refreshedAt: iso(20 * DAY) }));
    const snap = await collectInstagram(ctx);
    assertEquals(saved.length, 0);
    assert(snap.warnings.some((w) => /^토큰 자동 갱신 실패 \(만료까지 (39|40)일\)/.test(w)), JSON.stringify(snap.warnings));
  } finally { m.restore(); }
});

Deno.test('연결 전이거나 만료됐으면 알아볼 수 있는 오류로 멈춘다', async () => {
  const m = mockFetch(baseRoutes());
  try {
    let err = await collectInstagram(ctxWith(null).ctx).catch((e) => e);
    assertMatch(err.message, /아직 연결되지 않음/);
    err = await collectInstagram(ctxWith(freshToken({ expiresAt: iso(DAY) })).ctx).catch((e) => e);
    assertMatch(err.message, /만료됨/);
    assertEquals(m.calls.length, 0);
  } finally { m.restore(); }
});

// ---------- 연결 ----------
const env: Record<string, string> = { INSTAGRAM_APP_ID: 'APPID', INSTAGRAM_APP_SECRET: 'APPSECRET', SUPABASE_URL: 'https://proj.supabase.co' };
const connectDeps = (existing: StoredToken | null = null) => {
  const saved: StoredToken[] = [];
  return { saved, deps: {
    env: (n: string) => env[n],
    isOwner: (jwt: string) => Promise.resolve(jwt === 'OWNER-JWT'),
    loadToken: () => Promise.resolve(existing),
    saveToken: (t: StoredToken) => { saved.push(t); return Promise.resolve(); },
  } };
};
const connectRoutes = (permissions: string): Record<string, Route> => ({
  '/oauth/access_token': () => ({ data: [{ access_token: 'SHORT', user_id: '17840000', permissions }] }),
  '/access_token': () => ({ access_token: 'LONG', token_type: 'bearer', expires_in: 5_184_000 }),
  '/me': () => ({ user_id: '17840000', username: 'me' }),
});

async function startState(): Promise<string> {
  const { deps } = connectDeps();
  const res = await handleConnect(new Request('https://x/collect/instagram/connect', { method: 'POST', headers: { Authorization: 'Bearer OWNER-JWT' } }), deps);
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), 'https://lancekim1004.github.io');
  const auth = new URL((await res.json()).url);
  assertEquals(auth.origin + auth.pathname, 'https://www.instagram.com/oauth/authorize');
  assertEquals(auth.searchParams.get('scope'), 'instagram_business_basic,instagram_business_manage_insights');
  assertEquals(auth.searchParams.get('redirect_uri'), 'https://proj.supabase.co/functions/v1/collect/instagram/connect');
  return auth.searchParams.get('state')!;
}

Deno.test('연결: 읽기 권한 두 개만 허용되면 장기 토큰을 저장한다', async () => {
  const state = await startState();
  const m = mockFetch(connectRoutes('instagram_business_basic,instagram_business_manage_insights'));
  try {
    const { deps, saved } = connectDeps();
    const res = await handleConnect(new Request(`https://x/c?code=CODE123%23_&state=${encodeURIComponent(state)}`), deps);
    const body = await res.text();
    assertEquals(res.status, 200, body);
    assertEquals(saved[0].accessToken, 'LONG');
    assertEquals(saved[0].userId, '17840000');
    assert(!body.includes('LONG') && !body.includes('SHORT'));
    const exchange = m.calls.find((u) => u.pathname === '/oauth/access_token')!;
    assert(exchange);
  } finally { m.restore(); }
});

Deno.test('연결: 쓰기 권한이 섞이면 저장하지 않는다', async () => {
  const state = await startState();
  const m = mockFetch(connectRoutes('instagram_business_basic,instagram_business_manage_insights,instagram_business_content_publish'));
  try {
    const { deps, saved } = connectDeps();
    const res = await handleConnect(new Request(`https://x/c?code=C&state=${encodeURIComponent(state)}`), deps);
    assertEquals(res.status, 400);
    assertMatch(await res.text(), /content_publish/);
    assertEquals(saved.length, 0);
  } finally { m.restore(); }
});

Deno.test('연결: 서명이 틀린 state, 다른 계정은 거절한다', async () => {
  const m = mockFetch(connectRoutes('instagram_business_basic,instagram_business_manage_insights'));
  try {
    const { deps, saved } = connectDeps();
    let res = await handleConnect(new Request(`https://x/c?code=C&state=${Date.now()}.forged`), deps);
    assertEquals(res.status, 400);
    const state = await startState();
    const other = connectDeps(freshToken({ userId: '999' }));
    res = await handleConnect(new Request(`https://x/c?code=C&state=${encodeURIComponent(state)}`), other.deps);
    assertEquals(res.status, 409);
    assertEquals(saved.length + other.saved.length, 0);
  } finally { m.restore(); }
});

Deno.test('연결: 소유자가 아니면 시작 주소를 주지 않고, 주소만 열어서는 시작되지 않는다', async () => {
  const { deps } = connectDeps();
  let res = await handleConnect(new Request('https://x/c', { method: 'POST', headers: { Authorization: 'Bearer STRANGER' } }), deps);
  assertEquals(res.status, 401);
  res = await handleConnect(new Request('https://x/c', { method: 'POST' }), deps);
  assertEquals(res.status, 401);
  res = await handleConnect(new Request('https://x/c'), deps);
  assertEquals(res.status, 400);
  res = await handleConnect(new Request('https://x/c?error=access_denied&error_reason=%EB%B9%84%EB%B0%80%EB%B2%88%ED%98%B8%EB%A5%BC%20%EC%9E%85%EB%A0%A5'), deps);
  const body = await res.text();
  assert(!body.includes('비밀번호'), '주소에 들어온 임의 문구를 그대로 보여 주지 않음');
});

Deno.test('목록: 맨 위 고정된 옛 글이 있어도 다음 쪽을 계속 읽는다', async () => {
  const page1 = [
    { id: 'old-pinned', media_type: 'IMAGE', permalink: 'p0', timestamp: iso(400 * DAY) },
    ...Array.from({ length: 49 }, (_, i) => ({ id: `a${i}`, media_type: 'IMAGE', permalink: `pa${i}`, timestamp: iso((1 + i * 0.1) * DAY) })),
  ];
  const page2 = [{ id: 'b0', media_type: 'IMAGE', permalink: 'pb0', timestamp: iso(10 * DAY) }, { id: 'b1', media_type: 'IMAGE', permalink: 'pb1', timestamp: iso(100 * DAY) }];
  const m = mockFetch({
    ...baseRoutes(),
    '/me/media': (u) => (u.searchParams.get('after') === 'c1'
      ? { data: page2, paging: { cursors: { after: 'c2' } } }
      : { data: page1, paging: { cursors: { after: 'c1' }, next: 'https://graph.instagram.com/next' } }),
  });
  try {
    const snap = await collectInstagram(ctxWith(freshToken()).ctx);
    const ids = snap.posts.map((p) => p.externalId);
    assert(ids.includes('b0') && !ids.includes('b1') && !ids.includes('old-pinned'));
    assertEquals(m.calls.filter((u) => u.pathname.endsWith('/me/media')).length, 2);
  } finally { m.restore(); }
});

Deno.test('갱신한 토큰 저장이 두 번 실패하면 수집 실패로 알린다', async () => {
  const m = mockFetch({ ...baseRoutes(), '/refresh_access_token': () => ({ access_token: 'TOKEN-B', token_type: 'bearer', expires_in: 5_184_000 }) });
  try {
    let tries = 0;
    const { ctx } = ctxWith(freshToken({ expiresAt: iso(-40 * DAY), refreshedAt: iso(20 * DAY) }));
    ctx.saveToken = () => { tries++; return Promise.reject(new Error('db down')); };
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /갱신한 토큰을 저장하지 못함/);
    assertEquals(tries, 2);
  } finally { m.restore(); }
});
