// 실행: npx -y deno@latest test --allow-env supabase/functions/collect/youtube_test.ts
// 구글·유튜브 응답을 흉내 낸 가짜 fetch 로 연결과 수집을 확인한다(네트워크를 쓰지 않는다).
import { assert, assertEquals, assertMatch, assertRejects } from 'jsr:@std/assert@1';
import { collectYouTube, connectYouTube, READ_SCOPE } from './youtube.ts';
import type { ConnectDeps } from './connect.ts';
import type { CollectorContext, StoredToken } from './types.ts';

const DAY = 86_400_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const MY_CHANNEL = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const REDIRECT = 'https://example.supabase.co/functions/v1/collect/youtube';

interface Call {
  url: URL;
  method: string;
  form: URLSearchParams | null;
  authorization: string | null;
}
type Reply = { status?: number; body: unknown };
type Route = (call: Call) => Reply | unknown;

// 주소(호스트+경로)가 정확히 같은 줄로 응답한다. { status, body } 로 주면 그 상태 코드로 답한다.
function mockFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      url,
      method: init?.method ?? 'GET',
      form: init?.body instanceof URLSearchParams ? init.body : null,
      authorization: new Headers(init?.headers).get('authorization'),
    };
    calls.push(call);
    const route = routes[`${url.host}${url.pathname}`];
    const out = route ? route(call) : { status: 404, body: { error: { message: `no route ${url.pathname}` } } };
    const reply = (out && typeof out === 'object' && 'body' in out) ? out as Reply : { body: out };
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 }));
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const SECRETS: Record<string, string> = {
  YOUTUBE_API_KEY: 'APIKEY',
  YOUTUBE_CLIENT_ID: 'client-1.apps.googleusercontent.com',
  YOUTUBE_CLIENT_SECRET: 'GSECRET',
  YOUTUBE_CHANNEL: '@me',
};
Deno.env.set('YOUTUBE_CHANNEL', '@me');

function makeCtx(stored: StoredToken | null) {
  const saved: StoredToken[] = [];
  const ctx: CollectorContext = {
    today: '2026-12-13',
    scope: 'full',
    secret: (name) => { if (!(name in SECRETS)) throw new Error(`비밀 값 ${name} 없음`); return SECRETS[name]; },
    loadToken: () => Promise.resolve(saved.at(-1) ?? stored),
    saveToken: (t) => { saved.push(t); return Promise.resolve(); },
  };
  return { ctx, saved };
}

const storedToken = (over: Partial<StoredToken> = {}): StoredToken => ({
  accessToken: 'REFRESH-1', userId: MY_CHANNEL, username: '내 채널', scopes: [READ_SCOPE],
  expiresAt: 'infinity', refreshedAt: iso(5 * DAY), ...over,
});

const channel = (id = MY_CHANNEL) => ({
  id,
  snippet: { title: id === MY_CHANNEL ? '내 채널' : '다른 채널' },
  statistics: { subscriberCount: '120', viewCount: '5000', hiddenSubscriberCount: false },
  contentDetails: { relatedPlaylists: { uploads: 'UU-uploads' } },
});

const routes = (over: Record<string, Route> = {}): Record<string, Route> => ({
  'oauth2.googleapis.com/token': ({ form }) => form?.get('grant_type') === 'refresh_token'
    ? { access_token: 'ACCESS-R', expires_in: 3599, scope: READ_SCOPE, token_type: 'Bearer' }
    : { access_token: 'ACCESS-C', refresh_token: 'REFRESH-NEW', expires_in: 3599, scope: READ_SCOPE, token_type: 'Bearer' },
  'www.googleapis.com/youtube/v3/channels': () => ({ items: [channel()] }),
  'www.googleapis.com/youtube/v3/playlistItems': () => ({
    items: [
      { contentDetails: { videoId: 'v1', videoPublishedAt: iso(DAY) } },
      { contentDetails: { videoId: 'v2', videoPublishedAt: iso(2 * DAY) } },
    ],
  }),
  'www.googleapis.com/youtube/v3/videos': () => ({
    items: [
      { id: 'v1', snippet: { title: '긴 영상', publishedAt: iso(DAY), liveBroadcastContent: 'none' }, contentDetails: { duration: 'PT10M' }, statistics: { viewCount: '300', likeCount: '9', commentCount: '2' } },
      { id: 'v2', snippet: { title: '쇼츠', publishedAt: iso(2 * DAY), liveBroadcastContent: 'none' }, contentDetails: { duration: 'PT45S' }, statistics: { viewCount: '80' } },
    ],
  }),
  ...over,
});

const youtubeCalls = (calls: Call[]) => calls.filter((c) => c.url.host === 'www.googleapis.com');

Deno.test('연결 전에는 API 키로 YOUTUBE_CHANNEL 의 공개 수치를 읽는다', async () => {
  const m = mockFetch(routes());
  try {
    const snap = await collectYouTube(makeCtx(null).ctx);
    assertEquals(snap.account, { followers: 120, totalViews: 5000, viewsDay: null });
    assertEquals(snap.posts.map((p) => [p.externalId, p.format, p.views, p.likes]), [['v1', 'video', 300, 9], ['v2', 'short', 80, null]]);
    assert(youtubeCalls(m.calls).every((c) => c.url.searchParams.get('key') === 'APIKEY' && c.authorization === null));
    assertEquals(m.calls[0].url.searchParams.get('forHandle'), '@me');
    assert(!m.calls.some((c) => c.url.host === 'oauth2.googleapis.com'));
  } finally {
    m.restore();
  }
});

Deno.test('연결 뒤에는 갱신 토큰으로 접근 토큰을 받아 내 채널(mine)을 읽고, API 키는 쓰지 않는다', async () => {
  const m = mockFetch(routes());
  try {
    const { ctx, saved } = makeCtx(storedToken());
    const snap = await collectYouTube(ctx);
    assertEquals(snap.posts.length, 2);
    const refresh = m.calls[0];
    assertEquals(refresh.url.host, 'oauth2.googleapis.com');
    assertEquals(Object.fromEntries(refresh.form!), {
      grant_type: 'refresh_token', refresh_token: 'REFRESH-1', client_id: SECRETS.YOUTUBE_CLIENT_ID, client_secret: 'GSECRET',
    });
    const yt = youtubeCalls(m.calls);
    assert(yt.every((c) => c.authorization === 'Bearer ACCESS-R' && !c.url.searchParams.has('key')));
    assertEquals(yt[0].url.searchParams.get('mine'), 'true');
    assertEquals(saved, [], '바뀐 것이 없으면 다시 저장하지 않는다');
  } finally {
    m.restore();
  }
});

Deno.test('권한이 끊긴 갱신 토큰이면 API 키로 돌아가지 않고 다시 연결하라고 알린다', async () => {
  const m = mockFetch(routes({
    'oauth2.googleapis.com/token': () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }),
  }));
  try {
    await assertRejects(() => collectYouTube(makeCtx(storedToken()).ctx), Error, '연결 주소를 다시 열어');
    assertEquals(youtubeCalls(m.calls), []);
  } finally {
    m.restore();
  }
});

Deno.test('갱신 응답에 읽기 외 권한이 있으면 유튜브를 부르지 않는다', async () => {
  const m = mockFetch(routes({
    'oauth2.googleapis.com/token': () => ({ access_token: 'A', scope: `${READ_SCOPE} https://www.googleapis.com/auth/youtube`, token_type: 'Bearer' }),
  }));
  try {
    await assertRejects(() => collectYouTube(makeCtx(storedToken()).ctx), Error, '읽기 외 권한');
    assertEquals(youtubeCalls(m.calls), []);
  } finally {
    m.restore();
  }
});

Deno.test('구글이 새 갱신 토큰을 주면 바꿔 저장한다', async () => {
  const m = mockFetch(routes({
    'oauth2.googleapis.com/token': () => ({ access_token: 'ACCESS-R', refresh_token: 'REFRESH-2', scope: READ_SCOPE, token_type: 'Bearer' }),
  }));
  try {
    const { ctx, saved } = makeCtx(storedToken());
    await collectYouTube(ctx);
    assertEquals(saved.map((t) => t.accessToken), ['REFRESH-2']);
  } finally {
    m.restore();
  }
});

function deps() {
  const saved: StoredToken[] = [];
  const d: ConnectDeps = {
    secret: (name) => { if (!(name in SECRETS)) throw new Error(`비밀 값 ${name} 없음`); return SECRETS[name]; },
    saveToken: (t) => { saved.push(t); return Promise.resolve(); },
    redirectUri: REDIRECT,
    redact: (text) => text.replaceAll('GSECRET', '***'),
  };
  return { d, saved };
}

async function startState(d: ConnectDeps): Promise<string> {
  const res = await connectYouTube(new URL(REDIRECT), d);
  return new URL(res.headers.get('location')!).searchParams.get('state')!;
}

const callback = (state: string, code = 'CODE') => new URL(`${REDIRECT}?state=${encodeURIComponent(state)}&code=${code}&scope=${encodeURIComponent(READ_SCOPE)}`);

Deno.test('코드 없이 열면 읽기 권한 하나만, 갱신 토큰을 받도록 구글 권한 창으로 보낸다', async () => {
  const res = await connectYouTube(new URL(REDIRECT), deps().d);
  assertEquals(res.status, 302);
  const to = new URL(res.headers.get('location')!);
  assertEquals(`${to.host}${to.pathname}`, 'accounts.google.com/o/oauth2/v2/auth');
  assertEquals(to.searchParams.get('scope'), READ_SCOPE);
  assertEquals(to.searchParams.get('access_type'), 'offline');
  assertEquals(to.searchParams.get('prompt'), 'consent');
  assertEquals(to.searchParams.get('redirect_uri'), REDIRECT);
  assertEquals(to.searchParams.get('client_id'), SECRETS.YOUTUBE_CLIENT_ID);
  assert(!to.toString().includes('GSECRET'));
});

Deno.test('허용 후 돌아오면 갱신 토큰을 저장하고, 화면에는 토큰을 보이지 않는다', async () => {
  const { d, saved } = deps();
  const state = await startState(d);
  const m = mockFetch(routes());
  try {
    const res = await connectYouTube(callback(state), d);
    const body = await res.text();
    assertEquals(res.status, 200, body);
    assertMatch(body, /유튜브 연결 완료: 내 채널/);
    assert(!body.includes('REFRESH') && !body.includes('ACCESS'));
    assertEquals(saved.length, 1);
    assertEquals(saved[0].accessToken, 'REFRESH-NEW');
    assertEquals(saved[0].userId, MY_CHANNEL);
    assertEquals(saved[0].scopes, [READ_SCOPE]);
    assertEquals(saved[0].expiresAt, 'infinity');
    assertEquals(Object.fromEntries(m.calls[0].form!), {
      code: 'CODE', client_id: SECRETS.YOUTUBE_CLIENT_ID, client_secret: 'GSECRET', redirect_uri: REDIRECT, grant_type: 'authorization_code',
    });
  } finally {
    m.restore();
  }
});

Deno.test('허용한 채널이 YOUTUBE_CHANNEL 과 다르면 저장하지 않는다', async () => {
  const { d, saved } = deps();
  const state = await startState(d);
  const m = mockFetch(routes({
    'www.googleapis.com/youtube/v3/channels': ({ url }) => url.searchParams.get('forHandle')
      ? { items: [{ id: MY_CHANNEL }] }
      : { items: [channel('UCbbbbbbbbbbbbbbbbbbbbbb')] },
  }));
  try {
    const res = await connectYouTube(callback(state), d);
    assertEquals(res.status, 400);
    assertMatch(await res.text(), /다른 채널.*YOUTUBE_CHANNEL\(@me\)과 다름/);
    assertEquals(saved, []);
  } finally {
    m.restore();
  }
});

Deno.test('서명이 틀리거나 오래된 state 는 코드를 쓰지 않고 거절한다', async () => {
  const { d, saved } = deps();
  const m = mockFetch(routes());
  try {
    const old = Date.now() - 16 * 60_000;
    for (const state of ['123.abc', `${old}.0000`]) {
      const res = await connectYouTube(callback(state), d);
      assertEquals(res.status, 400);
    }
    assertEquals(m.calls, []);
    assertEquals(saved, []);
  } finally {
    m.restore();
  }
});

Deno.test('권한 창에서 체크 상자를 끄고 허용하면 저장하지 않고 다시 하라고 알린다', async () => {
  const { d, saved } = deps();
  const state = await startState(d);
  const m = mockFetch(routes({
    'oauth2.googleapis.com/token': () => ({ access_token: 'A', refresh_token: 'R', scope: '', token_type: 'Bearer' }),
  }));
  try {
    const res = await connectYouTube(callback(state), d);
    assertEquals(res.status, 400);
    assertMatch(await res.text(), /체크 상자를 켜고/);
    assertEquals(saved, []);
  } finally {
    m.restore();
  }
});

Deno.test('권한 창에서 취소하면 안내만 하고, 코드 교환 오류에서 클라이언트 시크릿을 가린다', async () => {
  const { d } = deps();
  const cancelled = await connectYouTube(new URL(`${REDIRECT}?error=access_denied`), d);
  assertMatch(await cancelled.text(), /연결을 취소했습니다/);

  const state = await startState(d);
  const m = mockFetch(routes({
    'oauth2.googleapis.com/token': () => ({ status: 401, body: { error: 'invalid_client', error_description: 'bad secret GSECRET' } }),
  }));
  try {
    const res = await connectYouTube(callback(state), d);
    const body = await res.text();
    assertEquals(res.status, 400);
    assert(!body.includes('GSECRET'));
    assertMatch(body, /\*\*\*/);
  } finally {
    m.restore();
  }
});
