// 실행: npx -y deno@latest test --allow-env supabase/functions/collect/threads_test.ts
// 쓰레드 API 응답을 흉내 낸 가짜 fetch 로 연결과 수집을 확인한다(네트워크를 쓰지 않는다).
import { assert, assertEquals, assertMatch, assertRejects } from 'jsr:@std/assert@1';
import { collectThreads, connectThreads } from './threads.ts';
import type { ConnectDeps } from './connect.ts';
import type { CollectorContext, Scope, StoredToken } from './types.ts';

const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const unix = (msFromNow: number) => Math.floor((Date.now() + msFromNow) / 1000);

interface Call {
  url: URL;
  method: string;
  form: URLSearchParams | null;
}
type Route = (call: Call) => unknown;

// 경로가 정확히 같은 줄로 응답한다.
function mockFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    const call: Call = {
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      form: init?.body instanceof URLSearchParams ? init.body : null,
    };
    calls.push(call);
    const route = routes[call.url.pathname];
    const body = route ? route(call) : { error: { message: `no route ${call.url.pathname}`, code: 1 } };
    const failed = (body as { error?: unknown; error_message?: unknown }).error || (body as { error_message?: unknown }).error_message;
    return Promise.resolve(new Response(JSON.stringify(body), { status: failed ? 400 : 200 }));
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const SECRETS = { THREADS_APP_ID: '222', THREADS_APP_SECRET: 'THSECRET' };
const READ = ['threads_basic', 'threads_manage_insights'];

function makeCtx(stored: StoredToken | null, scope: Scope = 'full') {
  const saved: StoredToken[] = [];
  const ctx: CollectorContext = {
    today: '2026-12-13',
    scope,
    secret: (name) => { if (!(name in SECRETS)) throw new Error(`비밀 값 ${name} 없음`); return SECRETS[name as keyof typeof SECRETS]; },
    loadToken: () => Promise.resolve(saved.at(-1) ?? stored),
    saveToken: (t) => { saved.push(t); return Promise.resolve(); },
  };
  return { ctx, saved };
}

const storedToken = (over: Partial<StoredToken> = {}): StoredToken => ({
  accessToken: 'STORED', userId: '9001', username: 'me', scopes: READ,
  expiresAt: new Date(unix(55 * DAY) * 1000).toISOString(), refreshedAt: iso(5 * DAY), ...over,
});

const thread = (id: string, over: Record<string, unknown> = {}) => ({
  id, media_type: 'TEXT_POST', permalink: `https://www.threads.com/@me/post/${id}`, shortcode: id, username: 'me',
  text: `${id} 제목\n둘째 줄`, timestamp: iso(DAY), ...over,
});

const routes = (over: Record<string, Route> = {}): Record<string, Route> => ({
  '/v1.0/debug_token': () => ({ data: { is_valid: true, scopes: READ, expires_at: unix(55 * DAY), data_access_expires_at: unix(80 * DAY) } }),
  '/refresh_access_token': ({ url }) => ({ access_token: `FRESH(${url.searchParams.get('access_token')})`, token_type: 'bearer', expires_in: 5_184_000 }),
  '/v1.0/me/threads_insights': () => ({ data: [{ name: 'followers_count', total_value: { value: 42 } }] }),
  '/v1.0/me/threads': () => ({
    data: [
      thread('t1'),
      thread('t2', { media_type: 'IMAGE', permalink: undefined, text: undefined }),
      thread('r1', { media_type: 'REPOST_FACADE' }),
    ],
    paging: { cursors: { before: 'b', after: 'a' } },
  }),
  '/v1.0/t1/insights': () => ({
    data: [
      { name: 'views', period: 'lifetime', values: [{ value: 500 }] },
      { name: 'likes', period: 'lifetime', values: [{ value: 7 }] },
      { name: 'replies', period: 'lifetime', values: [{ value: 3 }] },
      { name: 'reposts', period: 'lifetime', values: [{ value: 2 }] },
      { name: 'quotes', period: 'lifetime', values: [{ value: 1 }] },
      { name: 'shares', period: 'lifetime', values: [{ value: 4 }] },
    ],
  }),
  '/v1.0/t2/insights': () => ({ error: { message: 'unsupported', code: 10 } }),
  ...over,
});

Deno.test('저장된 토큰으로 게시글과 팔로워를 모으고, 남의 글 재게시는 뺀다', async () => {
  const m = mockFetch(routes());
  try {
    const { ctx, saved } = makeCtx(storedToken());
    const snap = await collectThreads(ctx);
    assertEquals(snap.account, { followers: 42, totalViews: null, viewsDay: null });
    assertEquals(snap.posts.map((p) => p.externalId), ['t1', 't2']);
    assertEquals(snap.posts[0], {
      externalId: 't1', title: 't1 제목', url: 'https://www.threads.com/@me/post/t1', publishedAt: snap.posts[0].publishedAt,
      format: 'text', views: 500, likes: 7, comments: 3, shares: 7,
    });
    assertEquals(snap.posts[1].url, 'https://www.threads.com/@me/post/t2');
    assertEquals(snap.posts[1].format, 'photo');
    assertEquals([snap.posts[1].views, snap.posts[1].shares], [null, null]);
    assertEquals(snap.warnings.length, 1);
    assertMatch(snap.warnings[0], /게시글 1개의 통계를 받지 못함/);
    assertEquals(saved.length, 0, '만료가 멀면 갱신하지 않는다');
    const data = m.calls.filter((c) => c.url.pathname !== '/v1.0/debug_token');
    assert(data.every((c) => c.url.host === 'graph.threads.com' && c.url.searchParams.get('access_token') === 'STORED'));
    const list = m.calls.find((c) => c.url.pathname === '/v1.0/me/threads')!;
    assertEquals(Number(list.url.searchParams.get('since')), Math.floor((Date.now() - 90 * DAY) / 1000));
  } finally {
    m.restore();
  }
});

Deno.test('목록이 한 쪽(100개)을 채우면 다음 쪽을 읽는다', async () => {
  const pages: string[] = [];
  const m = mockFetch(routes({
    '/v1.0/me/threads': ({ url }) => {
      const after = url.searchParams.get('after');
      pages.push(after ?? 'first');
      if (!after) return { data: Array.from({ length: 100 }, (_, i) => thread(`p${i}`)), paging: { cursors: { after: 'c1' } } };
      return { data: [thread('last')], paging: { cursors: { after: 'c2' } } };
    },
  }));
  try {
    const { ctx } = makeCtx(storedToken());
    const snap = await collectThreads(ctx);
    assertEquals(pages, ['first', 'c1']);
    assertEquals(snap.posts.length, 101);
  } finally {
    m.restore();
  }
});

const nearExpiry = { '/v1.0/debug_token': () => ({ data: { is_valid: true, scopes: READ, expires_at: unix(40 * DAY) } }) };

Deno.test('만료 50일 이내면 th_refresh_token 으로 갱신해 저장한다', async () => {
  const m = mockFetch(routes(nearExpiry));
  try {
    const { ctx, saved } = makeCtx(storedToken({ refreshedAt: iso(26 * 3_600_000) }));
    await collectThreads(ctx);
    const refresh = m.calls.find((c) => c.url.pathname === '/refresh_access_token')!;
    assertEquals(refresh.url.searchParams.get('grant_type'), 'th_refresh_token');
    assertEquals(saved.at(-1)?.accessToken, 'FRESH(STORED)');
    assert(m.calls.filter((c) => c.url.pathname === '/v1.0/me/threads').every((c) => c.url.searchParams.get('access_token') === 'FRESH(STORED)'));
  } finally {
    m.restore();
  }
});

Deno.test('갱신이 실패하면 기존 토큰으로 수집하고 경고를 남긴다', async () => {
  const m = mockFetch(routes({ ...nearExpiry, '/refresh_access_token': () => ({ error: { message: 'too new', code: 1 } }) }));
  try {
    const { ctx, saved } = makeCtx(storedToken({ refreshedAt: iso(26 * 3_600_000) }));
    const snap = await collectThreads(ctx);
    assert(snap.warnings.some((w) => w.startsWith('토큰 자동 갱신 실패')));
    assertEquals(saved.at(-1)?.accessToken, 'STORED');
  } finally {
    m.restore();
  }
});

Deno.test('읽기 외 권한이 있거나 권한이 빠진 토큰은 쓰지 않는다', async () => {
  for (const [scopes, pattern] of [
    [[...READ, 'threads_content_publish'], /읽기 외 권한\(threads_content_publish\)/],
    [['threads_basic'], /필요한 권한\(threads_manage_insights\)/],
  ] as const) {
    const m = mockFetch(routes({ '/v1.0/debug_token': () => ({ data: { is_valid: true, scopes, expires_at: unix(55 * DAY) } }) }));
    try {
      const { ctx } = makeCtx(storedToken());
      const e = await assertRejects(() => collectThreads(ctx));
      assertMatch((e as Error).message, pattern);
      assert(!m.calls.some((c) => c.url.pathname === '/v1.0/me/threads'));
    } finally {
      m.restore();
    }
  }
});

Deno.test('연결 전이면 연결 주소를 열라고 알린다', async () => {
  const m = mockFetch(routes());
  try {
    const { ctx } = makeCtx(null);
    await assertRejects(() => collectThreads(ctx), Error, '쓰레드가 아직 연결되지 않음');
  } finally {
    m.restore();
  }
});

// ---------- 연결 주소 ----------
const REDIRECT = 'https://project.example/functions/v1/collect/threads';
function deps() {
  const saved: StoredToken[] = [];
  const d: ConnectDeps = {
    secret: (name) => SECRETS[name as keyof typeof SECRETS],
    saveToken: (t) => { saved.push(t); return Promise.resolve(); },
    redirectUri: REDIRECT,
    redact: (t) => t.replaceAll('THSECRET', '***'),
  };
  return { d, saved };
}
const connectRoutes = (over: Record<string, Route> = {}) => routes({
  '/oauth/access_token': ({ form }) => ({ access_token: `SHORT(${form?.get('code')})`, token_type: 'bearer', user_id: 17841405793187218 }),
  '/access_token': ({ url }) => ({ access_token: `LONG(${url.searchParams.get('access_token')})`, token_type: 'bearer', expires_in: 5_184_000 }),
  '/v1.0/me': () => ({ id: '17841405793187218', username: 'nogon' }),
  ...over,
});

async function startState(d: ConnectDeps): Promise<string> {
  const res = await connectThreads(new URL(REDIRECT), d);
  return new URL(res.headers.get('Location')!).searchParams.get('state')!;
}

Deno.test('코드 없이 열면 읽기 권한 두 개만 요청하는 쓰레드 권한 창으로 보낸다', async () => {
  const { d } = deps();
  const res = await connectThreads(new URL(REDIRECT), d);
  assertEquals(res.status, 302);
  const to = new URL(res.headers.get('Location')!);
  assertEquals(to.origin + to.pathname, 'https://threads.com/oauth/authorize');
  assertEquals(to.searchParams.get('client_id'), '222');
  assertEquals(to.searchParams.get('redirect_uri'), REDIRECT);
  assertEquals(to.searchParams.get('scope'), 'threads_basic,threads_manage_insights');
  assertEquals(to.searchParams.get('response_type'), 'code');
  assert(to.searchParams.get('state'));
});

Deno.test('허용 후 돌아오면 코드를 60일 토큰으로 바꿔 저장하고, 화면에는 토큰을 보이지 않는다', async () => {
  const m = mockFetch(connectRoutes());
  try {
    const { d, saved } = deps();
    const state = await startState(d);
    const res = await connectThreads(new URL(`${REDIRECT}?code=CODE1%23_&state=${state}`), d);
    const body = await res.text();
    assertEquals(res.status, 200, body);
    assertMatch(body, /쓰레드 연결 완료: @nogon/);
    assert(!body.includes('LONG') && !body.includes('SHORT'));
    const exchange = m.calls.find((c) => c.url.pathname === '/oauth/access_token')!;
    assertEquals(exchange.method, 'POST');
    assertEquals(Object.fromEntries(exchange.form!), {
      client_id: '222', client_secret: 'THSECRET', grant_type: 'authorization_code', redirect_uri: REDIRECT, code: 'CODE1',
    });
    const long = m.calls.find((c) => c.url.pathname === '/access_token')!;
    assertEquals(long.url.searchParams.get('grant_type'), 'th_exchange_token');
    assertEquals(saved.length, 1);
    assertEquals(saved[0].accessToken, 'LONG(SHORT(CODE1))');
    assertEquals(saved[0].userId, '17841405793187218');
    assertEquals(saved[0].username, 'nogon');
    assertEquals(saved[0].scopes, READ);
  } finally {
    m.restore();
  }
});

Deno.test('서명이 틀리거나 오래된 state 는 코드를 쓰지 않고 거절한다', async () => {
  const m = mockFetch(connectRoutes());
  try {
    const { d, saved } = deps();
    const old = Date.now() - 16 * 60_000;
    for (const state of ['', `${Date.now()}.forged`, `${old}.whatever`]) {
      const res = await connectThreads(new URL(`${REDIRECT}?code=CODE1&state=${state}`), d);
      assertEquals(res.status, 400);
    }
    assertEquals(m.calls.length, 0);
    assertEquals(saved.length, 0);
  } finally {
    m.restore();
  }
});

Deno.test('권한 창에서 취소하면 안내만 하고, 읽기 외 권한 토큰은 저장하지 않는다', async () => {
  const { d, saved } = deps();
  const cancelled = await connectThreads(new URL(`${REDIRECT}?error=access_denied&error_reason=user_denied`), d);
  assertMatch(await cancelled.text(), /연결을 취소했습니다/);

  const m = mockFetch(connectRoutes({
    '/v1.0/debug_token': () => ({ data: { is_valid: true, scopes: [...READ, 'threads_delete'], expires_at: unix(60 * DAY) } }),
  }));
  try {
    const state = await startState(d);
    const res = await connectThreads(new URL(`${REDIRECT}?code=C&state=${state}`), d);
    assertEquals(res.status, 400);
    assertMatch(await res.text(), /읽기 외 권한\(threads_delete\)/);
    assertEquals(saved.length, 0);
  } finally {
    m.restore();
  }
});

Deno.test('코드 교환 오류 메시지에서 앱 시크릿을 가린다', async () => {
  const m = mockFetch(connectRoutes({
    '/oauth/access_token': () => ({ error_type: 'OAuthException', code: 400, error_message: 'bad secret THSECRET' }),
  }));
  try {
    const { d } = deps();
    const state = await startState(d);
    const res = await connectThreads(new URL(`${REDIRECT}?code=C&state=${state}`), d);
    const body = await res.text();
    assertEquals(res.status, 400);
    assert(!body.includes('THSECRET'), body);
    assertMatch(body, /bad secret \*\*\*/);
  } finally {
    m.restore();
  }
});

Deno.test('매시간 수집은 7일 안의 글만 목록으로 받는다', async () => {
  const m = mockFetch(routes());
  try {
    const { ctx } = makeCtx(storedToken(), 'recent');
    await collectThreads(ctx);
    const list = m.calls.find((c) => c.url.pathname === '/v1.0/me/threads')!;
    assertEquals(Number(list.url.searchParams.get('since')), Math.floor((Date.now() - 7 * DAY) / 1000));
  } finally {
    m.restore();
  }
});
