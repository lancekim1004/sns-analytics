// 인스타그램 수집기 (Instagram API with Facebook Login, graph.facebook.com).
// 토큰: 사람이 그래프 API 탐색기에서 받은 사용자 토큰을 비밀 값 INSTAGRAM_TOKEN 에 한 번 넣는다.
//   수집기가 60일짜리로 바꿔 Vault 에 두고, 그 뒤로는 만료 전에 스스로 갱신한다.
//   INSTAGRAM_TOKEN 이 바뀌면(재발급) 새 토큰으로 갈아탄다.
// 권한: 읽기 전용 네 개(ALLOWED_SCOPES)와 기본 프로필만. 이 밖의 권한이 있으면 토큰을 쓰지 않는다.
// 확인한 공식 문서 (2026-12):
//   페이스북 페이지 연결 필수, 권한 instagram_basic, instagram_manage_insights,
//   pages_show_list, pages_read_engagement                   - instagram-platform/overview, get-started
//   계정 찾기: debug_token 의 granular_scopes.target_ids(허용된 페이지·인스타 계정) → GET /{page}?fields=instagram_business_account
//     me/accounts 는 비즈니스 포트폴리오에 속한 페이지를 business_management 없이는 주지 않는다 - graph-api/changelog/version17.0
//     페이지 직접 조회는 "그 페이지에서 작업할 수 있는 사용자의 토큰"이면 된다         - graph-api/reference/page
//   단기 토큰 → 장기 토큰: GET /oauth/access_token?grant_type=fb_exchange_token (서버에서만)
//   장기 토큰 약 60일, "만료 전에 갱신할 수 있음"               - facebook-login/guides/access-tokens/get-long-lived
//   토큰 정보: GET /debug_token (scopes, expires_at, data_access_expires_at)
//   appsecret_proof = HMAC-SHA256(key=앱 시크릿, 토큰)          - graph-api/securing-requests
//   게시글 인사이트 views, shares, 최대 48시간 지연              - instagram-media/insights
import type { Collector, CollectorContext, PostFormat, PostSnapshot, StoredToken } from './types.ts';
import { TRACK_DAYS } from './types.ts';

const GRAPH = 'https://graph.facebook.com/v27.0';
const DAY_MS = 86_400_000;
const MAX_PAGES = 20;
const INSIGHT_CONCURRENCY = 4;
// 계정 조회수는 최대 48시간 늦게 확정된다. 지난 이틀 치를 매일 다시 받아 고친다.
const CORRECTION_DAYS = 2;
// 만료까지 이보다 적게 남았고, 마지막 갱신에서 이만큼 지났으면 갱신한다.
const REFRESH_WHEN_LEFT_MS = 50 * DAY_MS;
const REFRESH_MIN_AGE_MS = 25 * 3_600_000;

export const REQUIRED_SCOPES = ['instagram_basic', 'instagram_manage_insights', 'pages_show_list', 'pages_read_engagement'];
// public_profile 은 페이스북 로그인에 항상 붙는 기본 프로필(이름) 읽기 권한이다.
export const ALLOWED_SCOPES = [...REQUIRED_SCOPES, 'public_profile'];

const MEDIA_FIELDS_FULL = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count';
const MEDIA_FIELDS_BASIC = 'id,media_type,permalink,timestamp,like_count,comments_count';

const NOT_CONNECTED = '인스타그램이 아직 연결되지 않음: 안내서대로 받은 토큰을 Supabase 비밀 값 INSTAGRAM_TOKEN 에 넣어 주세요';
const EXPIRED = '인스타그램 토큰이 만료되었거나 폐기됨: 새 토큰을 받아 Supabase 비밀 값 INSTAGRAM_TOKEN 을 바꿔 주세요';

export class GraphError extends Error {
  constructor(readonly path: string, readonly status: number, readonly code: number | undefined, message: string) {
    super(`Instagram ${path} ${status}${code ? ` (code ${code})` : ''}: ${message}`);
  }
}

async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// deno-lint-ignore no-explicit-any
async function getJson(path: string, params: Record<string, string>): Promise<any> {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error) {
    const code = body?.error?.code;
    if (code === 190) throw new GraphError(path, res.status, code, EXPIRED);
    throw new GraphError(path, res.status, code, body?.error?.message ?? 'unknown error');
  }
  return body;
}

interface App {
  id: string;
  secret: string;
}

// ---------- 토큰 ----------
interface TokenInfo {
  scopes: string[];
  expiresAt: string;
  // 사람이 로그인 때 허용한 대상. 비어 있으면 대상을 따로 고르지 않은 토큰이다.
  pageIds: string[];
  igIds: string[];
}

// 토큰의 권한과 만료를 메타에 물어본다. 다른 앱 토큰, 무효 토큰, 권한 이상은 여기서 막는다.
async function inspect(app: App, token: string): Promise<TokenInfo> {
  const body = await getJson('debug_token', { input_token: token, access_token: `${app.id}|${app.secret}` });
  const d = body.data ?? {};
  if (d.is_valid !== true) throw new Error(EXPIRED);
  if (String(d.app_id) !== app.id) throw new Error('INSTAGRAM_TOKEN 이 이 앱(sns-analytics)에서 받은 토큰이 아님: 그래프 API 탐색기에서 앱을 sns-analytics 로 골라 다시 받아 주세요');
  const scopes: string[] = d.scopes ?? [];
  const extra = scopes.filter((s) => !ALLOWED_SCOPES.includes(s));
  if (extra.length) {
    throw new Error(`토큰에 읽기 외 권한(${extra.join(', ')})이 있어 사용하지 않음: 안내서의 폐기 방법으로 끊고 읽기 권한 네 개만으로 다시 받아 주세요`);
  }
  const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length) throw new Error(`토큰에 필요한 권한(${missing.join(', ')})이 빠져 있음: 권한을 추가해 다시 받아 주세요`);
  // 토큰 만료와 데이터 접근 만료 중 이른 쪽. 0 은 기한 없음.
  const ends = [d.expires_at, d.data_access_expires_at].filter((t) => typeof t === 'number' && t > 0) as number[];
  const granular: { scope: string; target_ids?: (string | number)[] }[] = d.granular_scopes ?? [];
  const targetsOf = (...names: string[]) =>
    [...new Set(granular.filter((g) => names.includes(g.scope)).flatMap((g) => g.target_ids ?? []).map(String))];
  return {
    scopes,
    expiresAt: ends.length ? new Date(Math.min(...ends) * 1000).toISOString() : 'infinity',
    pageIds: targetsOf('pages_show_list', 'pages_read_engagement'),
    igIds: targetsOf('instagram_basic', 'instagram_manage_insights'),
  };
}

async function exchange(app: App, token: string): Promise<string> {
  const body = await getJson('oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: app.id,
    client_secret: app.secret,
    fb_exchange_token: token,
  });
  if (!body.access_token) throw new Error('토큰 교환 응답에 access_token 이 없음');
  return body.access_token;
}

async function saveWithRetry(ctx: CollectorContext, token: StoredToken) {
  try {
    await ctx.saveToken(token);
  } catch {
    try {
      await ctx.saveToken(token);
    } catch (e) {
      throw new Error(`갱신한 토큰을 저장하지 못함 (다음 실행 때 다시 시도): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function seedOf(ctx: CollectorContext): string | null {
  try {
    return ctx.secret('INSTAGRAM_TOKEN');
  } catch {
    return null;
  }
}

// 이번 실행에 쓸 토큰을 정한다. 새로 넣은 토큰이면 60일짜리로 바꿔 저장하고,
// 저장된 토큰이면 만료가 다가올 때 갱신한다.
async function usableToken(ctx: CollectorContext, app: App, warnings: string[]): Promise<{ token: string; info: TokenInfo }> {
  const seed = seedOf(ctx);
  const stored = await ctx.loadToken();
  const seedHash = seed ? await sha256Hex(seed) : undefined;
  const now = new Date();

  if (seed && seedHash !== stored?.seedHash) {
    let token = seed;
    try {
      token = await exchange(app, seed);
    } catch (e) {
      warnings.push(`넣어 주신 토큰을 60일짜리로 바꾸지 못해 그대로 씀: ${e instanceof Error ? e.message : String(e)}`);
    }
    const info = await inspect(app, token);
    await saveWithRetry(ctx, {
      accessToken: token, userId: '', username: null, scopes: info.scopes,
      expiresAt: info.expiresAt, refreshedAt: now.toISOString(), seedHash,
    });
    return { token, info };
  }

  if (!stored) throw new Error(NOT_CONNECTED);
  const info = await inspect(app, stored.accessToken);
  const due = info.expiresAt !== 'infinity'
    && Date.parse(info.expiresAt) - now.getTime() < REFRESH_WHEN_LEFT_MS
    && now.getTime() - Date.parse(stored.refreshedAt) >= REFRESH_MIN_AGE_MS;
  if (!due) {
    if (info.expiresAt !== stored.expiresAt || info.scopes.join() !== stored.scopes.join()) {
      await saveWithRetry(ctx, { ...stored, scopes: info.scopes, expiresAt: info.expiresAt });
    }
    return { token: stored.accessToken, info };
  }
  try {
    const fresh = await exchange(app, stored.accessToken);
    const freshInfo = await inspect(app, fresh);
    await saveWithRetry(ctx, {
      ...stored, accessToken: fresh, scopes: freshInfo.scopes, expiresAt: freshInfo.expiresAt, refreshedAt: now.toISOString(),
    });
    return { token: fresh, info: freshInfo };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('갱신한 토큰을 저장하지 못함')) throw e;
    warnings.push(`토큰 자동 갱신 실패, 기존 토큰으로 수집함: ${e instanceof Error ? e.message : String(e)}`);
    await saveWithRetry(ctx, { ...stored, scopes: info.scopes, expiresAt: info.expiresAt, refreshedAt: now.toISOString() });
    return { token: stored.accessToken, info };
  }
}

// ---------- API ----------
// deno-lint-ignore no-explicit-any
type Graph = (path: string, params?: Record<string, string>) => Promise<any>;

// 모든 호출에 appsecret_proof 를 붙인다. 메타 앱에서 "앱 시크릿 요구"를 켜 두면
// 토큰만 새어 나가서는 API 를 부를 수 없다.
async function graphClient(app: App, token: string): Promise<Graph> {
  const proof = await hmacHex(app.secret, token);
  return (path, params = {}) => getJson(path, { ...params, access_token: token, appsecret_proof: proof });
}

interface Account {
  id: string;
  username?: string;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// 수집할 인스타그램 계정 후보. 허용된 페이지에 연결된 계정을 먼저 보고,
// 페이지로 못 찾으면 로그인 때 허용된 인스타 계정 ID 를 그대로 쓴다.
async function candidateAccounts(graph: Graph, info: TokenInfo, warnings: string[]): Promise<Account[]> {
  const found = new Map<string, Account>();
  const failures: string[] = [];
  for (const pageId of info.pageIds) {
    try {
      const page = await graph(pageId, { fields: 'instagram_business_account{id,username}' });
      const ig = page.instagram_business_account;
      if (ig?.id) found.set(String(ig.id), { id: String(ig.id), username: ig.username });
    } catch (e) {
      failures.push(msg(e));
    }
  }
  if (found.size) return [...found.values()];
  if (info.igIds.length) {
    if (info.pageIds.length) {
      warnings.push(`페이지로 인스타그램 계정을 찾지 못해 토큰에 허용된 계정을 바로 씀${failures.length ? `: ${failures[0]}` : ''}`);
    }
    return info.igIds.map((id) => ({ id }));
  }
  if (failures.length) throw new Error(`허용된 페이지를 읽지 못함: ${failures[0]}`);
  if (info.pageIds.length) return [];
  // 대상을 따로 고르지 않은 토큰. 개인 계정이 관리하는 페이지는 목록으로 찾을 수 있다.
  const body = await graph('me/accounts', { fields: 'name,instagram_business_account{id,username}', limit: '100' });
  return (body.data ?? [])
    .map((p: { instagram_business_account?: Account }) => p.instagram_business_account)
    .filter(Boolean)
    .map((a: Account) => ({ id: String(a.id), username: a.username }));
}

async function pickAccount(graph: Graph, accounts: Account[], wanted: string | undefined): Promise<string> {
  if (wanted) {
    const name = wanted.replace(/^@/, '');
    for (const a of accounts) {
      const username = a.username ?? (await graph(a.id, { fields: 'username' })).username;
      if (username === name) return a.id;
    }
    throw new Error(`토큰으로 볼 수 있는 인스타그램 계정 중 ${wanted} 이(가) 없음`);
  }
  if (accounts.length === 1) return accounts[0].id;
  if (accounts.length === 0) {
    throw new Error('토큰으로 볼 수 있는 페이지에 연결된 인스타그램 계정이 없음: 인스타그램이 페이스북 페이지에 연결됐는지, 토큰을 받을 때 그 페이지를 골랐는지 확인해 주세요');
  }
  throw new Error('인스타그램 계정이 여러 개 보임: Supabase 비밀 값 INSTAGRAM_ACCOUNT 에 수집할 사용자 이름을 넣어 주세요');
}

interface Media {
  id: string;
  caption?: string;
  media_type: 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM';
  media_product_type?: 'FEED' | 'REELS' | 'STORY' | 'AD';
  permalink: string;
  timestamp: string;
  like_count?: number;
  comments_count?: number;
}

function formatOf(m: Media): PostFormat {
  if (m.media_type === 'CAROUSEL_ALBUM') return 'carousel';
  if (m.media_type === 'IMAGE') return 'photo';
  if (m.media_product_type === 'FEED') return 'video';
  // REELS 이거나 구분 값을 못 받은 경우. 2022년 이후 인스타 영상은 릴스로 올라간다.
  return 'reel';
}

function titleOf(caption: string | undefined): string | null {
  return caption?.split('\n').map((l) => l.trim()).find(Boolean) ?? null;
}

async function recentMedia(graph: Graph, igId: string, warnings: string[]): Promise<Media[]> {
  const cutoff = Date.now() - TRACK_DAYS * DAY_MS;
  let fields = MEDIA_FIELDS_FULL;
  const out: Media[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params: Record<string, string> = { fields, limit: '50' };
    if (after) params.after = after;
    let body;
    try {
      body = await graph(`${igId}/media`, params);
    } catch (e) {
      // 필드 오류(code 100)는 기본 필드로 한 번만 다시 시도한다.
      if (e instanceof GraphError && e.code === 100 && fields === MEDIA_FIELDS_FULL) {
        fields = MEDIA_FIELDS_BASIC;
        warnings.push(`캡션·릴스 구분 값을 받지 못해 제목 없이 저장함: ${e.message}`);
        page--;
        continue;
      }
      throw e;
    }
    const items: Media[] = body.data ?? [];
    out.push(...items.filter((m) => Date.parse(m.timestamp) >= cutoff && m.media_product_type !== 'STORY'));
    after = body.paging?.cursors?.after;
    // 최신순이라 쪽의 마지막 글이 기준일보다 오래됐으면 그 뒤는 볼 필요가 없다.
    // (맨 위 고정 글처럼 중간에 걸러진 글로는 멈추지 않는다.)
    const more = Boolean(body.paging?.next) || items.length >= 50;
    const last = items.at(-1);
    if (!after || !more || !last || Date.parse(last.timestamp) < cutoff) return out;
  }
  warnings.push(`게시글 목록이 ${MAX_PAGES}쪽을 넘어 일부만 수집함`);
  return out;
}

function metricValue(data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[], name: string) {
  const item = data.find((d) => d.name === name);
  return item?.total_value?.value ?? item?.values?.[0]?.value ?? null;
}

async function withInsights(graph: Graph, media: Media[], warnings: string[]): Promise<PostSnapshot[]> {
  const failures: string[] = [];
  const out: PostSnapshot[] = new Array(media.length);
  let next = 0;
  async function worker() {
    while (next < media.length) {
      const i = next++;
      const m = media[i];
      let views: number | null = null;
      let shares: number | null = null;
      try {
        const body = await graph(`${m.id}/insights`, { metric: 'views,shares' });
        views = metricValue(body.data ?? [], 'views');
        shares = metricValue(body.data ?? [], 'shares');
      } catch (e) {
        failures.push(e instanceof Error ? e.message : String(e));
      }
      out[i] = {
        externalId: m.id,
        title: titleOf(m.caption),
        url: m.permalink,
        publishedAt: new Date(m.timestamp).toISOString(),
        format: formatOf(m),
        views,
        likes: m.like_count ?? null,
        comments: m.comments_count ?? null,
        shares,
      };
    }
  }
  await Promise.all(Array.from({ length: INSIGHT_CONCURRENCY }, worker));
  if (failures.length) warnings.push(`게시글 ${failures.length}개의 조회수를 받지 못함: ${failures[0]}`);
  return out;
}

// KST 하루(0시~24시) 동안의 계정 전체 조회수.
async function dayViews(graph: Graph, igId: string, kstDay: string): Promise<number | null> {
  const since = Date.parse(`${kstDay}T00:00:00+09:00`) / 1000;
  const body = await graph(`${igId}/insights`, {
    metric: 'views',
    period: 'day',
    metric_type: 'total_value',
    since: String(since),
    until: String(since + 86_400),
  });
  return metricValue(body.data ?? [], 'views');
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export const collectInstagram: Collector = async (ctx) => {
  const warnings: string[] = [];
  const app: App = { id: ctx.secret('INSTAGRAM_APP_ID'), secret: ctx.secret('INSTAGRAM_APP_SECRET') };
  const { token, info } = await usableToken(ctx, app, warnings);
  const graph = await graphClient(app, token);

  const igId = await pickAccount(graph, await candidateAccounts(graph, info, warnings), Deno.env.get('INSTAGRAM_ACCOUNT'));
  const me = await graph(igId, { fields: 'username,followers_count' });

  // 오늘 줄의 하루 조회수 = 어제(KST) 하루 조회수. 지난 줄은 늦게 확정된 값으로 고친다.
  let viewsDay: number | null = null;
  const viewsDayCorrections: { date: string; viewsDay: number }[] = [];
  try {
    viewsDay = await dayViews(graph, igId, addDays(ctx.today, -1));
    for (let back = 1; back <= CORRECTION_DAYS; back++) {
      const rowDate = addDays(ctx.today, -back);
      const v = await dayViews(graph, igId, addDays(rowDate, -1));
      if (v != null) viewsDayCorrections.push({ date: rowDate, viewsDay: v });
    }
  } catch (e) {
    warnings.push(`계정 조회수를 받지 못함: ${e instanceof Error ? e.message : String(e)}`);
  }

  const media = await recentMedia(graph, igId, warnings);
  const posts = await withInsights(graph, media, warnings);

  return {
    account: { followers: me.followers_count ?? null, totalViews: null, viewsDay },
    viewsDayCorrections,
    posts,
    warnings,
  };
};
