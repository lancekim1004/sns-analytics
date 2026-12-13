// 실행: npx -y deno@latest test --allow-env supabase/functions/collect/instagram_test.ts
// 메타 API 응답을 흉내 낸 가짜 fetch 로 수집기를 확인한다(네트워크를 쓰지 않는다).
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert@1';
import { collectInstagram } from './instagram.ts';
import type { CollectorContext, Scope, StoredToken } from './types.ts';

const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const unix = (msFromNow: number) => Math.floor((Date.now() + msFromNow) / 1000);
const sha = async (t: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join('');

type Route = (url: URL) => unknown;
function mockFetch(routes: Record<string, Route>) {
  const calls: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.pathname.endsWith(k));
    const body = key ? routes[key](url) : { error: { message: `no route ${url.pathname}`, code: 1 } };
    const status = (body as { error?: unknown })?.error ? 400 : 200;
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  return async () => {
    const before = Object.fromEntries(Object.keys(vars).map((k) => [k, Deno.env.get(k)]));
    for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v);
    try { await fn(); } finally {
      for (const [k, v] of Object.entries(before)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  };
}

// 비밀 값과 Vault 를 흉내 낸다.
function makeCtx(secrets: Record<string, string>, stored: StoredToken | null = null, scope: Scope = 'full') {
  const saved: StoredToken[] = [];
  const ctx: CollectorContext = {
    today: '2026-12-13',
    scope,
    secret: (name) => { if (!(name in secrets)) throw new Error(`비밀 값 ${name} 없음`); return secrets[name]; },
    loadToken: () => Promise.resolve(saved.at(-1) ?? stored),
    saveToken: (t) => { saved.push(t); return Promise.resolve(); },
  };
  return { ctx, saved };
}
const APP = { INSTAGRAM_APP_ID: '111', INSTAGRAM_APP_SECRET: 'APPSECRET' };

const READ = ['instagram_basic', 'instagram_manage_insights', 'pages_show_list', 'pages_read_engagement', 'public_profile'];
const granular = (pages: string[], igs: string[]) => [
  { scope: 'pages_show_list', target_ids: pages },
  { scope: 'pages_read_engagement', target_ids: pages },
  { scope: 'instagram_basic', target_ids: igs },
  { scope: 'instagram_manage_insights', target_ids: igs },
  { scope: 'public_profile' },
];
const debug = (over: Record<string, unknown> = {}) => () => ({
  data: {
    app_id: '111', is_valid: true, scopes: READ, expires_at: unix(60 * DAY), data_access_expires_at: unix(90 * DAY),
    granular_scopes: granular(['page1'], ['1784']), ...over,
  },
});
const routes = (over: Record<string, Route> = {}): Record<string, Route> => ({
  '/oauth/access_token': (u) => ({ access_token: `LONG(${u.searchParams.get('fb_exchange_token')})`, token_type: 'bearer' }),
  '/debug_token': debug(),
  '/v27.0/page1': () => ({ id: 'page1', instagram_business_account: { id: '1784', username: 'me' } }),
  '/me/accounts': () => ({ data: [] }),
  '/v27.0/1784': () => ({ id: '1784', username: 'me', followers_count: 321 }),
  '/1784/insights': (u) => ({ data: [{ name: 'views', period: 'day', total_value: { value: Number(u.searchParams.get('since')) % 1000 } }] }),
  '/1784/media': () => ({
    data: [
      { id: 'm1', caption: '\n  첫 줄 제목\n둘째 줄', media_type: 'VIDEO', media_product_type: 'REELS', permalink: 'https://instagram.example/p/1', timestamp: iso(1 * DAY), like_count: 10, comments_count: 2 },
      { id: 'm2', media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED', permalink: 'https://instagram.example/p/2', timestamp: iso(3 * DAY), like_count: 5, comments_count: 0 },
      { id: 'm3', media_type: 'IMAGE', media_product_type: 'FEED', permalink: 'https://instagram.example/p/3', timestamp: iso(200 * DAY), like_count: 1, comments_count: 0 },
    ],
    paging: { cursors: { after: 'c1' } },
  }),
  '/m1/insights': (u) => {
    const asked = u.searchParams.get('metric')!.split(',');
    const all: Record<string, number> = { views: 900, shares: 4, reach: 700, saved: 12, ig_reels_avg_watch_time: 4200 };
    return { data: asked.map((name) => ({ name, values: [{ value: all[name] }] })) };
  },
  '/m2/insights': () => ({ error: { message: 'unsupported', code: 10 } }),
  ...over,
});
const storedToken = async (over: Partial<StoredToken> = {}): Promise<StoredToken> => ({
  accessToken: 'STORED', userId: '', username: null, scopes: READ,
  expiresAt: new Date(unix(55 * DAY) * 1000).toISOString(), refreshedAt: iso(5 * DAY), seedHash: await sha('SEED'), ...over,
});
const dataCalls = (calls: URL[]) => calls.filter((u) => !u.pathname.endsWith('/debug_token') && !u.pathname.endsWith('/oauth/access_token'));

Deno.test('새로 넣은 토큰을 60일짜리로 바꿔 저장하고 graph.facebook.com 으로 수집한다', async () => {
  const m = mockFetch(routes());
  const { ctx, saved } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const snap = await collectInstagram(ctx);
    assertEquals(saved.length, 1);
    assertEquals(saved[0].accessToken, 'LONG(SEED)');
    assertEquals(saved[0].seedHash, await sha('SEED'));
    assertEquals(Date.parse(saved[0].expiresAt), unix(60 * DAY) * 1000, '토큰 만료(60일)가 데이터 접근 만료(90일)보다 이르다');
    assert(m.calls.every((u) => u.origin === 'https://graph.facebook.com' && u.pathname.startsWith('/v27.0/')));
    assert(m.calls.some((u) => u.pathname.endsWith('/page1') && u.searchParams.get('fields')!.includes('instagram_business_account')), '허용된 페이지를 직접 조회');
    assert(!m.calls.some((u) => u.pathname.endsWith('/me/accounts')), '페이지 목록(me/accounts)은 쓰지 않음');
    assertEquals(snap.warnings.filter((w) => w.includes('페이지로')).length, 0);
    assertEquals(snap.account.followers, 321);
    assertEquals(snap.posts.map((p) => p.externalId), ['m1', 'm2']);
    const [reel, album] = snap.posts;
    assertEquals([reel.format, reel.title, reel.views, reel.shares, reel.likes], ['reel', '첫 줄 제목', 900, 4, 10]);
    assertEquals([reel.saves, reel.reach, reel.avgWatchMs], [12, 700, 4200], '릴스는 저장·도달·평균 시청 시간까지');
    assertEquals([album.format, album.title, album.views], ['carousel', null, null]);
    assert(snap.warnings.some((w) => w.includes('게시글 1개의 조회수')));
    const day = (d: string) => (Date.parse(`${d}T00:00:00+09:00`) / 1000) % 1000;
    assertEquals(snap.account.viewsDay, day('2026-12-12'));
    assertEquals(snap.viewsDayCorrections, [
      { date: '2026-12-12', viewsDay: day('2026-12-11') },
      { date: '2026-12-11', viewsDay: day('2026-12-10') },
    ]);
  } finally { m.restore(); }
});

Deno.test('데이터 호출에는 모두 appsecret_proof 를 붙이고 앱 시크릿 자체는 보내지 않는다', async () => {
  const m = mockFetch(routes());
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    await collectInstagram(ctx);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('APPSECRET'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const proof = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('LONG(SEED)')))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const data = dataCalls(m.calls);
    assert(data.length > 5 && data.every((u) => u.searchParams.get('appsecret_proof') === proof && u.searchParams.get('access_token') === 'LONG(SEED)'));
    assert(data.every((u) => !u.toString().includes('APPSECRET')));
  } finally { m.restore(); }
});

Deno.test('읽기 외 권한이 있는 토큰은 저장도 수집도 하지 않는다', async () => {
  const m = mockFetch(routes({ '/debug_token': debug({ scopes: [...READ, 'instagram_manage_messages', 'pages_manage_posts'] }) }));
  const { ctx, saved } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /읽기 외 권한\(instagram_manage_messages, pages_manage_posts\)/);
    assertEquals(saved.length, 0);
    assertEquals(dataCalls(m.calls).length, 0);
  } finally { m.restore(); }
});

Deno.test('필요한 권한이 빠진 토큰은 무엇이 빠졌는지 알려 준다', async () => {
  const m = mockFetch(routes({ '/debug_token': debug({ scopes: ['instagram_basic', 'pages_show_list'] }) }));
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /instagram_manage_insights, pages_read_engagement\)이 빠져/);
  } finally { m.restore(); }
});

Deno.test('다른 앱에서 받은 토큰은 쓰지 않는다', async () => {
  const m = mockFetch(routes({ '/debug_token': debug({ app_id: '999' }) }));
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /이 앱\(sns-analytics\)에서 받은 토큰이 아님/);
  } finally { m.restore(); }
});

Deno.test('만료·폐기된 토큰은 새 토큰을 넣으라는 오류로 멈춘다', async () => {
  const m = mockFetch(routes({ '/debug_token': debug({ is_valid: false }) }));
  const { ctx } = makeCtx({ ...APP }, await storedToken());
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /새 토큰을 받아 Supabase 비밀 값 INSTAGRAM_TOKEN/);
  } finally { m.restore(); }
});

Deno.test('토큰을 아직 넣지 않았으면 연결 전 오류', async () => {
  const m = mockFetch(routes());
  const { ctx } = makeCtx({ ...APP });
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /아직 연결되지 않음/);
  } finally { m.restore(); }
});

Deno.test('저장된 토큰은 만료가 멀면 갱신하지 않고 그대로 쓴다', async () => {
  const m = mockFetch(routes({ '/debug_token': debug({ expires_at: unix(55 * DAY), data_access_expires_at: 0 }) }));
  const { ctx, saved } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }, await storedToken());
  try {
    await collectInstagram(ctx);
    assertEquals(m.calls.filter((u) => u.pathname.endsWith('/oauth/access_token')).length, 0);
    assert(dataCalls(m.calls).every((u) => u.searchParams.get('access_token') === 'STORED'));
    assertEquals(saved.length, 0, '바뀐 것이 없으면 저장하지 않음');
  } finally { m.restore(); }
});

Deno.test('만료가 50일 안으로 다가오면 갱신해 저장한다', async () => {
  let n = 0;
  const m = mockFetch(routes({
    '/debug_token': (u) => (u.searchParams.get('input_token') === 'STORED'
      ? debug({ expires_at: unix(20 * DAY) })()
      : debug({ expires_at: unix(60 * DAY) })()),
    '/oauth/access_token': () => ({ access_token: `NEW${++n}` }),
  }));
  const { ctx, saved } = makeCtx({ ...APP }, await storedToken({ expiresAt: new Date(unix(20 * DAY) * 1000).toISOString() }));
  try {
    const snap = await collectInstagram(ctx);
    assertEquals(saved.at(-1)?.accessToken, 'NEW1');
    assertEquals(saved.at(-1)?.seedHash, await sha('SEED'), '원래 토큰 해시는 유지');
    assert(dataCalls(m.calls).every((u) => u.searchParams.get('access_token') === 'NEW1'));
    assertEquals(snap.warnings.filter((w) => w.includes('갱신')).length, 0);
  } finally { m.restore(); }
});

Deno.test('갱신이 거절되면 경고만 남기고 기존 토큰으로 수집한다', async () => {
  const m = mockFetch(routes({
    '/debug_token': debug({ expires_at: unix(20 * DAY) }),
    '/oauth/access_token': () => ({ error: { message: 'cannot refresh', code: 1 } }),
  }));
  const { ctx, saved } = makeCtx({ ...APP }, await storedToken({ refreshedAt: iso(3 * DAY) }));
  try {
    const snap = await collectInstagram(ctx);
    assert(snap.warnings.some((w) => w.startsWith('토큰 자동 갱신 실패')));
    assertEquals(saved.at(-1)?.accessToken, 'STORED');
    assert(Date.now() - Date.parse(saved.at(-1)!.refreshedAt) < 60_000, '하루 뒤에 다시 시도하도록 시도 시각을 기록');
    assertEquals(snap.posts.length, 2);
  } finally { m.restore(); }
});

Deno.test('INSTAGRAM_TOKEN 을 새 토큰으로 바꾸면 갈아탄다', async () => {
  const m = mockFetch(routes());
  const { ctx, saved } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED2' }, await storedToken());
  try {
    await collectInstagram(ctx);
    assertEquals(saved.at(-1)?.accessToken, 'LONG(SEED2)');
    assertEquals(saved.at(-1)?.seedHash, await sha('SEED2'));
  } finally { m.restore(); }
});

Deno.test('계정이 여러 개면 INSTAGRAM_ACCOUNT 로 고르고, 고르지 않았으면 멈춘다', async () => {
  const m = mockFetch(routes({
    '/debug_token': debug({ granular_scopes: granular(['p1', 'p2'], ['1', '1784']) }),
    '/v27.0/p1': () => ({ instagram_business_account: { id: '1', username: 'first' } }),
    '/v27.0/p2': () => ({ instagram_business_account: { id: '1784', username: 'second' } }),
  }));
  try {
    const err = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx).catch((e) => e);
    assertMatch(err.message, /INSTAGRAM_ACCOUNT/);
    await withEnv({ INSTAGRAM_ACCOUNT: '@second' }, async () => {
      const snap = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx);
      assertEquals(snap.account.followers, 321);
    })();
  } finally { m.restore(); }
});

Deno.test('페이지 조회가 막히면 토큰에 허용된 인스타 계정 ID 로 바로 수집하고 이유를 남긴다', async () => {
  const m = mockFetch(routes({ '/v27.0/page1': () => ({ error: { message: 'Missing permissions', code: 10 } }) }));
  try {
    const snap = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx);
    assertEquals(snap.account.followers, 321);
    assertEquals(snap.posts.length, 2);
    assert(snap.warnings.some((w) => w.startsWith('페이지로 인스타그램 계정을 찾지 못해') && w.includes('Missing permissions')));
  } finally { m.restore(); }
});

Deno.test('허용 대상이 기록되지 않은 토큰은 페이지 목록(me/accounts)으로 찾는다', async () => {
  const m = mockFetch(routes({
    '/debug_token': debug({ granular_scopes: [{ scope: 'instagram_basic' }, { scope: 'pages_show_list' }] }),
    '/me/accounts': () => ({ data: [{ id: 'page1', instagram_business_account: { id: '1784', username: 'me' } }] }),
  }));
  try {
    const snap = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx);
    assertEquals(snap.account.followers, 321);
  } finally { m.restore(); }
});

Deno.test('허용된 페이지에 인스타그램이 연결되지 않았으면 할 일을 알려 준다', async () => {
  const m = mockFetch(routes({
    '/debug_token': debug({ granular_scopes: granular(['page1'], []) }),
    '/v27.0/page1': () => ({ id: 'page1' }),
  }));
  try {
    const err = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx).catch((e) => e);
    assertMatch(err.message, /페이스북 페이지에 연결됐는지/);
  } finally { m.restore(); }
});

Deno.test('캡션 필드가 거부되면 기본 필드로 다시 받고 경고를 남긴다', async () => {
  const base = routes();
  const m = mockFetch(routes({
    '/1784/media': (u) => (u.searchParams.get('fields')!.includes('caption')
      ? { error: { message: 'Tried accessing nonexisting field (caption)', code: 100 } }
      : base['/1784/media'](u)),
  }));
  try {
    const snap = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx);
    assertEquals(snap.posts.length, 2);
    assert(snap.warnings.some((w) => w.includes('제목 없이')));
  } finally { m.restore(); }
});

Deno.test('목록: 맨 위 고정된 옛 글이 있어도 다음 쪽을 계속 읽는다', async () => {
  const page1 = [
    { id: 'old-pinned', media_type: 'IMAGE', permalink: 'p0', timestamp: iso(400 * DAY) },
    ...Array.from({ length: 49 }, (_, i) => ({ id: `a${i}`, media_type: 'IMAGE', permalink: `pa${i}`, timestamp: iso((1 + i * 0.1) * DAY) })),
  ];
  const page2 = [{ id: 'b0', media_type: 'IMAGE', permalink: 'pb0', timestamp: iso(10 * DAY) }, { id: 'b1', media_type: 'IMAGE', permalink: 'pb1', timestamp: iso(100 * DAY) }];
  const m = mockFetch(routes({
    '/1784/media': (u) => (u.searchParams.get('after') === 'c1'
      ? { data: page2, paging: { cursors: { after: 'c2' } } }
      : { data: page1, paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/next' } }),
  }));
  try {
    const snap = await collectInstagram(makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' }).ctx);
    const ids = snap.posts.map((p) => p.externalId);
    assert(ids.includes('b0') && !ids.includes('b1') && !ids.includes('old-pinned'));
    assertEquals(m.calls.filter((u) => u.pathname.endsWith('/1784/media')).length, 2);
  } finally { m.restore(); }
});

Deno.test('매시간 수집은 7일 안의 글과 팔로워만 읽고 하루 조회수는 읽지 않는다', async () => {
  const m = mockFetch(routes({
    '/1784/media': () => ({
      data: [
        { id: 'm1', media_type: 'IMAGE', media_product_type: 'FEED', permalink: 'https://instagram.example/p/1', timestamp: iso(1 * DAY) },
        { id: 'm8', media_type: 'IMAGE', media_product_type: 'FEED', permalink: 'https://instagram.example/p/8', timestamp: iso(8 * DAY) },
      ],
    }),
  }));
  const { ctx } = makeCtx(APP, await storedToken(), 'recent');
  try {
    const snap = await collectInstagram(ctx);
    assertEquals(snap.posts.map((p) => p.externalId), ['m1']);
    assertEquals(snap.account.followers, 321);
    assertEquals(snap.account.viewsDay, null);
    assertEquals(snap.viewsDayCorrections, []);
    assert(!m.calls.some((u) => u.pathname.endsWith('/1784/insights')), '계정 하루 조회수를 부르지 않음');
  } finally { m.restore(); }
});

Deno.test('저장·도달 값을 거절당해도 조회수와 공유는 다시 받고, 거절 사유를 알린다', async () => {
  const m = mockFetch(routes({
    '/m1/insights': (u) => (u.searchParams.get('metric') === 'views,shares'
      ? { data: [{ name: 'views', values: [{ value: 900 }] }, { name: 'shares', values: [{ value: 4 }] }] }
      : { error: { message: 'metric not supported', code: 100 } }),
  }));
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const snap = await collectInstagram(ctx);
    const reel = snap.posts.find((p) => p.externalId === 'm1')!;
    assertEquals([reel.views, reel.shares, reel.saves, reel.reach, reel.avgWatchMs], [900, 4, null, null, null]);
    assert(snap.warnings.some((w) => w.startsWith('reel 게시글의 저장·도달 값을 받지 못함')));
  } finally { m.restore(); }
});

Deno.test('매일 아침 수집은 전날 계정 도달을 팔로워·비팔로워로 나눠 받고, 지난 줄도 고친다', async () => {
  const m = mockFetch(routes({
    '/1784/insights': (u) => {
      const since = Number(u.searchParams.get('since'));
      if (u.searchParams.get('metric') === 'reach') {
        assertEquals([u.searchParams.get('breakdown'), u.searchParams.get('metric_type')], ['follow_type', 'total_value']);
        return { data: [{ name: 'reach', period: 'day', total_value: { value: 0, breakdowns: [{ dimension_keys: ['follow_type'], results: [
          { dimension_values: ['FOLLOWER'], value: since % 7 },
          { dimension_values: ['NON_FOLLOWER'], value: since % 100 },
        ] }] } }] };
      }
      return { data: [{ name: 'views', period: 'day', total_value: { value: 5 } }] };
    },
  }));
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const snap = await collectInstagram(ctx);
    const at = (d: string) => Date.parse(`${d}T00:00:00+09:00`) / 1000;
    const split = (d: string) => ({ followers: at(d) % 7, nonFollowers: at(d) % 100 });
    assertEquals(snap.account.reach, split('2026-12-12'));
    assertEquals(snap.viewsDayCorrections, [
      { date: '2026-12-12', viewsDay: 5, reach: split('2026-12-11') },
      { date: '2026-12-11', viewsDay: 5, reach: split('2026-12-10') },
    ]);
  } finally { m.restore(); }
});

Deno.test('계정 도달 나누기가 거절돼도 하루 조회수는 받고 이유를 남긴다', async () => {
  const m = mockFetch(routes({
    '/1784/insights': (u) => (u.searchParams.get('metric') === 'reach'
      ? { error: { message: 'breakdown not supported', code: 100 } }
      : { data: [{ name: 'views', period: 'day', total_value: { value: 5 } }] }),
  }));
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const snap = await collectInstagram(ctx);
    assertEquals([snap.account.viewsDay, snap.account.reach], [5, null]);
    assertEquals(snap.warnings.filter((w) => w.startsWith('계정 도달(팔로워·비팔로워)을 받지 못함')).length, 1);
  } finally { m.restore(); }
});

Deno.test('피드 글은 팔로우·프로필 방문을, 릴스는 넘김 비율을 받고, 거절되면 그 값만 빼고 다시 받는다', async () => {
  const feed = { views: 50, shares: 1, reach: 40, saved: 2, follows: 3, profile_visits: 7 };
  const m = mockFetch(routes({
    '/m1/insights': (u) => {
      const asked = u.searchParams.get('metric')!.split(',');
      if (asked.includes('reels_skip_rate')) return { error: { message: 'skip rate unavailable', code: 100 } };
      const all: Record<string, number> = { views: 900, shares: 4, reach: 700, saved: 12, ig_reels_avg_watch_time: 4200 };
      return { data: asked.map((name) => ({ name, values: [{ value: all[name] }] })) };
    },
    '/m2/insights': (u) => ({ data: u.searchParams.get('metric')!.split(',').map((name) => ({ name, values: [{ value: feed[name as keyof typeof feed] }] })) }),
  }));
  const { ctx } = makeCtx({ ...APP, INSTAGRAM_TOKEN: 'SEED' });
  try {
    const snap = await collectInstagram(ctx);
    const [reel, album] = snap.posts;
    assertEquals([reel.reach, reel.avgWatchMs, reel.skipRate], [700, 4200, null]);
    assertEquals([album.follows, album.profileVisits, album.reach], [3, 7, 40]);
    assert(snap.warnings.some((w) => w.startsWith('reel 게시글의 넘김 비율 값을 받지 못함')));
  } finally { m.restore(); }
});
