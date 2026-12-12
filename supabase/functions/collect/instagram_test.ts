// 실행: npx -y deno@latest test --allow-env supabase/functions/collect/instagram_test.ts
// 메타 API 응답을 흉내 낸 가짜 fetch 로 수집기를 확인한다(네트워크를 쓰지 않는다).
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert@1';
import { collectInstagram } from './instagram.ts';
import type { CollectorContext } from './types.ts';

const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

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

const ctx: CollectorContext = {
  today: '2026-12-13',
  secret: (name) => { if (name !== 'INSTAGRAM_TOKEN') throw new Error(name); return 'TOKEN-A'; },
  loadToken: () => Promise.resolve(null),
  saveToken: () => Promise.resolve(),
};

const readOnly = { data: [{ permission: 'instagram_basic', status: 'granted' }, { permission: 'instagram_manage_insights', status: 'granted' }] };
const routes = (over: Record<string, Route> = {}): Record<string, Route> => ({
  '/me/permissions': () => readOnly,
  '/me/assigned_instagram_accounts': () => ({ data: [{ id: '1784', username: 'me' }] }),
  '/v27.0/1784': () => ({ id: '1784', followers_count: 321 }),
  '/1784/insights': (u) => ({ data: [{ name: 'views', period: 'day', total_value: { value: Number(u.searchParams.get('since')) % 1000 } }] }),
  '/1784/media': () => ({
    data: [
      { id: 'm1', caption: '\n  첫 줄 제목\n둘째 줄', media_type: 'VIDEO', media_product_type: 'REELS', permalink: 'https://instagram.example/p/1', timestamp: iso(1 * DAY), like_count: 10, comments_count: 2 },
      { id: 'm2', media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED', permalink: 'https://instagram.example/p/2', timestamp: iso(3 * DAY), like_count: 5, comments_count: 0 },
      { id: 'm3', media_type: 'IMAGE', media_product_type: 'FEED', permalink: 'https://instagram.example/p/3', timestamp: iso(200 * DAY), like_count: 1, comments_count: 0 },
    ],
    paging: { cursors: { after: 'c1' } },
  }),
  '/m1/insights': () => ({ data: [{ name: 'views', values: [{ value: 900 }] }, { name: 'shares', values: [{ value: 4 }] }] }),
  '/m2/insights': () => ({ error: { message: 'unsupported', code: 10 } }),
  ...over,
});

Deno.test('graph.facebook.com 으로 수집해 Snapshot 을 만들고 90일 넘은 글은 뺀다', async () => {
  const m = mockFetch(routes());
  try {
    const snap = await collectInstagram(ctx);
    assert(m.calls.every((u) => u.origin === 'https://graph.facebook.com' && u.pathname.startsWith('/v27.0/')));
    assert(m.calls.every((u) => !u.searchParams.has('appsecret_proof')), '앱 시크릿이 없으면 증명을 붙이지 않음');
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
  } finally { m.restore(); }
});

Deno.test('읽기 외 권한이 있는 토큰은 아무것도 수집하지 않고 멈춘다', async () => {
  const m = mockFetch(routes({
    '/me/permissions': () => ({ data: [...readOnly.data, { permission: 'instagram_manage_messages', status: 'granted' }, { permission: 'instagram_content_publish', status: 'declined' }] }),
  }));
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /읽기 외 권한\(instagram_manage_messages\)/);
    assertEquals(m.calls.length, 1, '권한 확인 뒤 다른 호출을 하지 않음');
  } finally { m.restore(); }
});

Deno.test('권한 목록을 못 읽으면 경고만 남기고 수집한다', async () => {
  const m = mockFetch(routes({ '/me/permissions': () => ({ error: { message: 'nope', code: 100 } }) }));
  try {
    const snap = await collectInstagram(ctx);
    assertEquals(snap.posts.length, 2);
    assert(snap.warnings.some((w) => w.startsWith('토큰 권한 목록을 확인하지 못함')));
  } finally { m.restore(); }
});

Deno.test('만료·폐기된 토큰은 할 일을 알려 주는 오류로 멈춘다', async () => {
  const m = mockFetch(routes({ '/me/permissions': () => ({ error: { message: 'Error validating access token', code: 190 } }) }));
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /새 토큰을 발급해 Supabase 비밀 값 INSTAGRAM_TOKEN/);
  } finally { m.restore(); }
});

Deno.test('계정이 여러 개면 INSTAGRAM_ACCOUNT 로 고른다', withEnv({ INSTAGRAM_ACCOUNT: '@second' }, async () => {
  const m = mockFetch(routes({
    '/me/assigned_instagram_accounts': () => ({ data: [{ id: '1', username: 'first' }, { id: '1784', username: 'second' }] }),
  }));
  try {
    const snap = await collectInstagram(ctx);
    assertEquals(snap.account.followers, 321);
  } finally { m.restore(); }
}));

Deno.test('계정이 여러 개인데 고르지 않았으면 멈춘다', async () => {
  const m = mockFetch(routes({
    '/me/assigned_instagram_accounts': () => ({ data: [{ id: '1', username: 'first' }, { id: '2', username: 'second' }] }),
  }));
  try {
    const err = await collectInstagram(ctx).catch((e) => e);
    assertMatch(err.message, /INSTAGRAM_ACCOUNT/);
  } finally { m.restore(); }
});

Deno.test('앱 시크릿이 있으면 모든 호출에 appsecret_proof 를 붙인다', withEnv({ INSTAGRAM_APP_SECRET: 'APPSECRET' }, async () => {
  const m = mockFetch(routes());
  try {
    await collectInstagram(ctx);
    // HMAC-SHA256(key=APPSECRET, msg=TOKEN-A) 를 독립적으로 계산해 비교
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('APPSECRET'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const expected = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('TOKEN-A')))].map((b) => b.toString(16).padStart(2, '0')).join('');
    assert(m.calls.length > 0 && m.calls.every((u) => u.searchParams.get('appsecret_proof') === expected));
    assert(m.calls.every((u) => !u.toString().includes('APPSECRET')), '앱 시크릿 자체는 보내지 않음');
  } finally { m.restore(); }
}));

Deno.test('캡션 필드가 거부되면 기본 필드로 다시 받고 경고를 남긴다', async () => {
  const base = routes();
  const m = mockFetch(routes({
    '/1784/media': (u) => (u.searchParams.get('fields')!.includes('caption')
      ? { error: { message: 'Tried accessing nonexisting field (caption)', code: 100 } }
      : base['/1784/media'](u)),
  }));
  try {
    const snap = await collectInstagram(ctx);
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
    const snap = await collectInstagram(ctx);
    const ids = snap.posts.map((p) => p.externalId);
    assert(ids.includes('b0') && !ids.includes('b1') && !ids.includes('old-pinned'));
    assertEquals(m.calls.filter((u) => u.pathname.endsWith('/1784/media')).length, 2);
  } finally { m.restore(); }
});
