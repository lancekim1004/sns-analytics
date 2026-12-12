// 인스타그램 연결.
// 1) 대시보드의 "연결하기"가 로그인 토큰을 붙여 POST 하면, 소유자인지 확인하고 서명된 인스타그램 로그인 주소를 준다.
// 2) 인스타그램 로그인 후 GET 으로 돌아오면 서명을 확인하고, 코드를 60일짜리 토큰으로 바꿔 Vault 에 저장한다.
// 서명(state)은 소유자에게만 발급되므로, 다른 사람이 자기 계정으로 연결을 끝까지 진행할 수 없다.
// 토큰은 사람 눈이나 채팅을 거치지 않는다.
// 확인한 공식 문서 (2026-12): instagram-api-with-instagram-login/business-login, reference/access_token
//   인증 주소 https://www.instagram.com/oauth/authorize (client_id, redirect_uri, response_type=code, scope, state)
//   코드 교환 POST https://api.instagram.com/oauth/access_token -> data[0].{access_token,user_id,permissions}
//   장기 토큰 GET https://graph.instagram.com/access_token?grant_type=ig_exchange_token (60일)
import type { StoredToken } from './types.ts';
import { graph, GRAPH } from './instagram.ts';

// 읽기 권한만 요청한다. 이 밖의 권한이 함께 허용되면 저장하지 않는다.
const SCOPES = ['instagram_business_basic', 'instagram_business_manage_insights'];
const STATE_MAX_AGE_MS = 15 * 60_000;
// 연결 시작 요청을 받는 대시보드 주소
const DASHBOARD_ORIGIN = 'https://lancekim1004.github.io';

export const CONNECT_PATH = '/functions/v1/collect/instagram/connect';

interface Deps {
  env: (name: string) => string | undefined;
  // 로그인 토큰(JWT)의 주인이 등록된 소유자인지
  isOwner: (jwt: string) => Promise<boolean>;
  loadToken: () => Promise<StoredToken | null>;
  saveToken: (token: StoredToken) => Promise<void>;
}

const CORS = {
  'Access-Control-Allow-Origin': DASHBOARD_ORIGIN,
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Vary': 'Origin',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

function text(body: string, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

const b64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

// state = 발급시각.임의값.서명. 앱 시크릿으로 서명해서, 소유자가 시작한 로그인만 받아들인다.
async function makeState(secret: string): Promise<string> {
  const payload = `${Date.now()}.${crypto.randomUUID()}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(payload));
  return `${payload}.${b64url(sig)}`;
}

async function stateOk(state: string, secret: string): Promise<boolean> {
  const [ts, nonce, sig] = state.split('.');
  if (!ts || !nonce || !sig || !(Date.now() - Number(ts) < STATE_MAX_AGE_MS)) return false;
  const expected = b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(`${ts}.${nonce}`)));
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

const RESTART = '대시보드에서 연결하기를 다시 눌러 주세요.';

export async function handleConnect(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const appId = deps.env('INSTAGRAM_APP_ID');
  const appSecret = deps.env('INSTAGRAM_APP_SECRET');
  const notReady = '준비가 덜 됐습니다: Supabase 비밀 값 INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET 을 먼저 넣어 주세요.';
  const redirectUri = `${deps.env('SUPABASE_URL')}${CONNECT_PATH}`;

  // 1) 연결 시작: 소유자 확인 후 서명된 인스타그램 로그인 주소를 돌려준다.
  if (req.method === 'POST') {
    const jwt = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!jwt || !(await deps.isOwner(jwt).catch(() => false))) return json({ error: '소유자 로그인이 필요합니다.' }, 401);
    if (!appId || !appSecret) return json({ error: notReady }, 503);
    const auth = new URL('https://www.instagram.com/oauth/authorize');
    auth.searchParams.set('client_id', appId);
    auth.searchParams.set('redirect_uri', redirectUri);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('scope', SCOPES.join(','));
    auth.searchParams.set('state', await makeState(appSecret));
    return json({ url: auth.toString() });
  }

  // 2) 인스타그램 로그인 후 돌아왔을 때
  if (!appId || !appSecret) return text(notReady, 503);
  const params = new URL(req.url).searchParams;
  if (params.get('error')) {
    const reason = params.get('error_reason') === 'user_denied' ? '권한 허용을 취소함' : '인스타그램이 연결을 거절함';
    return text(`연결하지 않았습니다 (${reason}). ${RESTART}`, 400);
  }
  if (!params.get('code') || !(await stateOk(params.get('state') ?? '', appSecret))) {
    return text(`연결 요청이 오래됐거나 올바르지 않습니다. ${RESTART}`, 400);
  }

  const code = (params.get('code') ?? '').replace(/#_$/, '');
  const hide: string[] = [appSecret, code];
  const redact = (s: string) => hide.filter(Boolean).reduce((t, v) => t.replaceAll(v, '***'), s);
  try {
    const res = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: appId, client_secret: appSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json().catch(() => ({}));
    const short = Array.isArray(body?.data) ? body.data[0] : body;
    if (!res.ok || !short?.access_token) {
      throw new Error(`코드 교환 실패 ${res.status}: ${body?.error_message ?? body?.error?.message ?? 'unknown error'}`);
    }
    hide.push(short.access_token);

    const granted: string[] = Array.isArray(short.permissions)
      ? short.permissions
      : String(short.permissions ?? '').split(',').map((s: string) => s.trim()).filter(Boolean);
    const extra = granted.filter((p) => !SCOPES.includes(p));
    const missing = SCOPES.filter((p) => !granted.includes(p));
    if (extra.length) {
      return text(`읽기 외 권한(${extra.join(', ')})이 함께 허용되어 저장하지 않았습니다. 메타 앱 설정에서 이 권한을 빼고 다시 연결해 주세요.`, 400);
    }
    if (missing.length) {
      return text(`필요한 권한(${missing.join(', ')})이 허용되지 않아 저장하지 않았습니다. 다시 연결하면서 모두 허용해 주세요.`, 400);
    }

    const longUrl = new URL(`${GRAPH}/access_token`);
    longUrl.searchParams.set('grant_type', 'ig_exchange_token');
    longUrl.searchParams.set('client_secret', appSecret);
    longUrl.searchParams.set('access_token', short.access_token);
    const longRes = await fetch(longUrl, { signal: AbortSignal.timeout(20_000) });
    const long = await longRes.json().catch(() => ({}));
    if (!longRes.ok || typeof long.access_token !== 'string' || typeof long.expires_in !== 'number') {
      throw new Error(`장기 토큰 교환 실패 ${longRes.status}: ${long?.error?.message ?? 'unknown error'}`);
    }
    hide.push(long.access_token);

    const me = await graph('me', { fields: 'user_id,username' }, long.access_token);
    const userId = String(me.user_id ?? me.id);

    // 처음 연결한 계정만 받는다. 다른 계정으로 바꾸려면 Vault 의 token_instagram 을 지우고 다시 연결한다.
    const existing = await deps.loadToken();
    if (existing && existing.userId !== userId) {
      return text('이미 다른 인스타그램 계정이 연결돼 있어 저장하지 않았습니다.', 409);
    }

    const now = Date.now();
    await deps.saveToken({
      accessToken: long.access_token,
      userId,
      username: me.username ?? null,
      scopes: granted,
      expiresAt: new Date(now + long.expires_in * 1000).toISOString(),
      refreshedAt: new Date(now).toISOString(),
    });
    const days = Math.round(long.expires_in / 86_400);
    return text(`인스타그램 연결 완료${me.username ? ` (@${me.username})` : ''}.\n허용된 권한: ${granted.join(', ')}\n토큰 유효기간 ${days}일, 수집기가 만료 전에 자동으로 갱신합니다.\n이 창은 닫아도 됩니다.`);
  } catch (e) {
    return text(`연결 중 오류가 났습니다: ${redact(e instanceof Error ? e.message : String(e))}`, 502);
  }
}
