// 쓰레드 수집기 (Threads API, graph.threads.com).
// 연결: 사람이 연결 주소(GET .../collect/threads)를 한 번 열어 "허용"을 누르면, 이 파일의
//   connectThreads 가 받은 코드를 60일짜리 토큰으로 바꿔 Vault 에 둔다. 토큰은 화면에 나오지 않는다.
//   그 뒤로는 수집기가 만료 전에 스스로 갱신한다.
// 권한: threads_basic, threads_manage_insights 두 개만. 이 밖의 권한이 있으면 토큰을 쓰지 않는다.
// 확인한 공식 문서 (2026-12, developers.facebook.com/documentation/threads):
//   앱 ID·시크릿은 쓰레드 전용 값을 쓴다 ("2 app IDs and app secrets")   - get-started
//   권한 창 threads.com/oauth/authorize, 코드 1시간·1회용, 끝의 #_ 제거   - get-started/get-access-tokens-and-permissions
//   코드 → 단기 토큰 POST /oauth/access_token (grant_type=authorization_code)
//   단기 → 장기 GET /access_token?grant_type=th_exchange_token (60일)  - get-started/long-lived-tokens
//   갱신 GET /refresh_access_token?grant_type=th_refresh_token (24시간 이상 지난 유효 토큰, 갱신 시점부터 60일)
//   토큰 검사 GET /v1.0/debug_token, 앱 토큰 TH|앱ID|시크릿              - reference/debug, get-started/app-access-tokens
//   계정 views 는 "프로필 조회수"라 저장하지 않는다. 하루 조회수는 대시보드가 게시글 증가분으로 계산한다 - insights
//   게시글 인사이트 views, likes, replies, reposts, quotes, shares (lifetime) - insights
//   목록 GET /me/threads: limit 최대 100, since(유닉스 시각), after 커서. 다른 사람 글 재게시는 REPOST_FACADE - reference/user, posts/reposts
import type { Collector, CollectorContext, PostFormat, PostSnapshot, StoredToken } from './types.ts';
import { SCOPE_DAYS } from './types.ts';
import { hmacHex, keepFresh, type TokenInfo } from './meta_token.ts';

const HOST = 'https://graph.threads.com';
const GRAPH = `${HOST}/v1.0`;
const DAY_MS = 86_400_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const INSIGHT_CONCURRENCY = 4;
const STATE_TTL_MS = 15 * 60_000;

export const REQUIRED_SCOPES = ['threads_basic', 'threads_manage_insights'];

const NOT_CONNECTED = '쓰레드가 아직 연결되지 않음: 안내서의 연결 주소를 열어 "허용"을 눌러 주세요';
const EXPIRED = '쓰레드 토큰이 만료되었거나 폐기됨: 안내서의 연결 주소를 다시 열어 주세요';

export class ThreadsError extends Error {
  constructor(readonly path: string, readonly status: number, readonly code: number | undefined, message: string) {
    super(`Threads ${path} ${status}${code ? ` (code ${code})` : ''}: ${message}`);
  }
}

// 오류 모양이 두 가지다: 데이터 호출은 {error:{message,code}}, 토큰 발급은 {error_message,code}.
// deno-lint-ignore no-explicit-any
async function call(url: URL, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error || body?.error_message) {
    const code = body?.error?.code ?? body?.code;
    const path = url.pathname.replace(/^\/v1\.0\//, '');
    if (code === 190) throw new ThreadsError(path, res.status, code, EXPIRED);
    throw new ThreadsError(path, res.status, code, body?.error?.message ?? body?.error_message ?? 'unknown error');
  }
  return body;
}

function urlOf(base: string, params: Record<string, string>): URL {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url;
}

interface App {
  id: string;
  secret: string;
}

function appOf(secret: (name: string) => string): App {
  return { id: secret('THREADS_APP_ID'), secret: secret('THREADS_APP_SECRET') };
}

// ---------- 토큰 ----------
async function inspect(app: App, token: string): Promise<TokenInfo> {
  // 다른 앱의 토큰이면 메타가 여기서 오류를 낸다("did not match the Viewing App").
  const body = await call(urlOf(`${GRAPH}/debug_token`, { input_token: token, access_token: `TH|${app.id}|${app.secret}` }));
  const d = body.data ?? {};
  if (d.is_valid !== true) throw new Error(EXPIRED);
  const scopes: string[] = d.scopes ?? [];
  const extra = scopes.filter((s) => !REQUIRED_SCOPES.includes(s));
  if (extra.length) {
    throw new Error(`토큰에 읽기 외 권한(${extra.join(', ')})이 있어 사용하지 않음: 안내서의 폐기 방법으로 끊고 다시 연결해 주세요`);
  }
  const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length) throw new Error(`토큰에 필요한 권한(${missing.join(', ')})이 빠져 있음: 연결 주소를 다시 열어 모두 허용해 주세요`);
  // 토큰 만료와 데이터 접근 만료(공개 프로필이 아니면 90일) 중 이른 쪽. 0 은 기한 없음.
  const ends = [d.expires_at, d.data_access_expires_at].filter((t) => typeof t === 'number' && t > 0) as number[];
  return { scopes, expiresAt: ends.length ? new Date(Math.min(...ends) * 1000).toISOString() : 'infinity' };
}

async function refresh(token: string): Promise<string> {
  const body = await call(urlOf(`${HOST}/refresh_access_token`, { grant_type: 'th_refresh_token', access_token: token }));
  if (!body.access_token) throw new Error('토큰 갱신 응답에 access_token 이 없음');
  return body.access_token;
}

async function longLived(app: App, shortToken: string): Promise<string> {
  const body = await call(urlOf(`${HOST}/access_token`, {
    grant_type: 'th_exchange_token',
    client_secret: app.secret,
    access_token: shortToken,
  }));
  if (!body.access_token) throw new Error('장기 토큰 교환 응답에 access_token 이 없음');
  return body.access_token;
}

async function stateFor(app: App, issuedAt: number): Promise<string> {
  return `${issuedAt}.${await hmacHex(app.secret, `threads-connect.${issuedAt}`)}`;
}

async function stateOk(app: App, state: string | null, now: number): Promise<boolean> {
  const issuedAt = Number(state?.split('.')[0]);
  if (!Number.isFinite(issuedAt) || now - issuedAt > STATE_TTL_MS || issuedAt > now) return false;
  return state === await stateFor(app, issuedAt);
}

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

export interface ConnectDeps {
  secret: (name: string) => string;
  saveToken: (token: StoredToken) => Promise<void>;
  // 메타에 등록한 연결 주소. 권한 창과 코드 교환에 똑같이 보내야 한다.
  redirectUri: string;
  redact: (text: string) => string;
}

// 연결 주소. 코드 없이 열면 쓰레드 권한 창으로 보내고, 허용 후 돌아오면 토큰을 받아 저장한다.
// 개발 모드 앱은 쓰레드 테스터만 허용할 수 있고, state 서명으로 남이 만든 코드를 끼워 넣는 것을 막는다.
export async function connectThreads(url: URL, deps: ConnectDeps): Promise<Response> {
  const now = Date.now();
  try {
    const app = appOf(deps.secret);
    if (url.searchParams.get('error')) return text('쓰레드 연결을 취소했습니다. 다시 하려면 연결 주소를 다시 열어 주세요.');

    const code = url.searchParams.get('code')?.replace(/#_$/, '');
    if (!code) {
      const authorize = urlOf('https://threads.com/oauth/authorize', {
        client_id: app.id,
        redirect_uri: deps.redirectUri,
        scope: REQUIRED_SCOPES.join(','),
        response_type: 'code',
        state: await stateFor(app, now),
      });
      return new Response(null, { status: 302, headers: { Location: authorize.toString() } });
    }
    if (!await stateOk(app, url.searchParams.get('state'), now)) {
      return text('연결 요청이 만료되었거나 올바르지 않습니다. 연결 주소를 처음부터 다시 열어 주세요.', 400);
    }

    const short = await call(new URL(`${HOST}/oauth/access_token`), {
      method: 'POST',
      body: new URLSearchParams({
        client_id: app.id,
        client_secret: app.secret,
        grant_type: 'authorization_code',
        redirect_uri: deps.redirectUri,
        code,
      }),
    });
    const token = await longLived(app, short.access_token);
    const info = await inspect(app, token);
    // user_id 는 큰 숫자라 JSON 에서 깨질 수 있어 /me 로 문자열 ID 를 받는다.
    const me = await call(urlOf(`${GRAPH}/me`, { fields: 'id,username', access_token: token }));
    await deps.saveToken({
      accessToken: token,
      userId: String(me.id),
      username: me.username ?? null,
      scopes: info.scopes,
      expiresAt: info.expiresAt,
      refreshedAt: new Date(now).toISOString(),
    });
    return text(`쓰레드 연결 완료: @${me.username}\n이 창은 닫아도 됩니다.`);
  } catch (e) {
    return text(`쓰레드 연결 실패: ${deps.redact(e instanceof Error ? e.message : String(e))}`, 400);
  }
}

// ---------- 수집 ----------
// deno-lint-ignore no-explicit-any
type Api = (path: string, params?: Record<string, string>) => Promise<any>;

interface Thread {
  id: string;
  media_type: 'TEXT_POST' | 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM' | 'AUDIO' | 'REPOST_FACADE';
  permalink?: string;
  shortcode?: string;
  username?: string;
  text?: string;
  timestamp: string;
}

const FORMATS: Record<Exclude<Thread['media_type'], 'REPOST_FACADE'>, PostFormat> = {
  TEXT_POST: 'text',
  IMAGE: 'photo',
  VIDEO: 'video',
  CAROUSEL_ALBUM: 'carousel',
  AUDIO: 'video',
};

async function recentThreads(api: Api, days: number, warnings: string[]): Promise<Thread[]> {
  const since = Math.floor((Date.now() - days * DAY_MS) / 1000);
  const out: Thread[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params: Record<string, string> = {
      fields: 'id,media_type,permalink,shortcode,username,text,timestamp',
      limit: String(PAGE_SIZE),
      since: String(since),
    };
    if (after) params.after = after;
    const body = await api('me/threads', params);
    const items: Thread[] = body.data ?? [];
    out.push(...items.filter((t) => t.media_type !== 'REPOST_FACADE'));
    after = body.paging?.cursors?.after;
    if (!after || items.length < PAGE_SIZE) return out;
  }
  warnings.push(`게시글 목록이 ${MAX_PAGES}쪽을 넘어 일부만 수집함`);
  return out;
}

function metricValue(data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[], name: string): number | null {
  const item = data.find((d) => d.name === name);
  return item?.total_value?.value ?? item?.values?.[0]?.value ?? null;
}

function sumKnown(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

async function withInsights(api: Api, threads: Thread[], warnings: string[]): Promise<PostSnapshot[]> {
  const failures: string[] = [];
  const out: PostSnapshot[] = new Array(threads.length);
  let next = 0;
  async function worker() {
    while (next < threads.length) {
      const i = next++;
      const t = threads[i];
      let data: Parameters<typeof metricValue>[0] = [];
      try {
        data = (await api(`${t.id}/insights`, { metric: 'views,likes,replies,reposts,quotes,shares' })).data ?? [];
      } catch (e) {
        failures.push(e instanceof Error ? e.message : String(e));
      }
      const m = (name: string) => metricValue(data, name);
      out[i] = {
        externalId: t.id,
        title: t.text?.split('\n').map((l) => l.trim()).find(Boolean) ?? null,
        // 저작권 콘텐츠가 있으면 permalink 가 빠진다.
        url: t.permalink ?? `https://www.threads.com/@${t.username}/post/${t.shortcode}`,
        publishedAt: new Date(t.timestamp).toISOString(),
        format: FORMATS[t.media_type as keyof typeof FORMATS] ?? 'text',
        views: m('views'),
        likes: m('likes'),
        comments: m('replies'),
        // 쓰레드에서 글을 퍼뜨리는 방법(재게시, 인용, 보내기)을 모두 공유로 센다.
        shares: sumKnown([m('reposts'), m('quotes'), m('shares')]),
      };
    }
  }
  await Promise.all(Array.from({ length: INSIGHT_CONCURRENCY }, worker));
  if (failures.length) warnings.push(`게시글 ${failures.length}개의 통계를 받지 못함: ${failures[0]}`);
  return out;
}

async function usableToken(ctx: CollectorContext, app: App, warnings: string[]): Promise<string> {
  const stored = await ctx.loadToken();
  if (!stored) throw new Error(NOT_CONNECTED);
  const { token } = await keepFresh(ctx, stored, (t) => inspect(app, t), refresh, warnings);
  return token;
}

export const collectThreads: Collector = async (ctx) => {
  const warnings: string[] = [];
  const token = await usableToken(ctx, appOf(ctx.secret), warnings);
  const api: Api = (path, params = {}) => call(urlOf(`${GRAPH}/${path}`, { ...params, access_token: token }));

  let followers: number | null = null;
  try {
    followers = metricValue((await api('me/threads_insights', { metric: 'followers_count' })).data ?? [], 'followers_count');
  } catch (e) {
    warnings.push(`팔로워 수를 받지 못함: ${e instanceof Error ? e.message : String(e)}`);
  }

  const posts = await withInsights(api, await recentThreads(api, SCOPE_DAYS[ctx.scope], warnings), warnings);
  return { account: { followers, totalViews: null, viewsDay: null }, posts, warnings };
};
