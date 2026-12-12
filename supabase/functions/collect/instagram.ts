// 인스타그램 수집기 (Instagram API with Unified Login, graph.facebook.com).
// 토큰: 메타 앱 대시보드에서 발급한 시스템 사용자 토큰을 Supabase 비밀 값 INSTAGRAM_TOKEN 에 넣는다.
// 권한: instagram_basic, instagram_manage_insights (읽기 전용). 이 밖의 권한이 있으면 토큰을 쓰지 않는다.
// 확인한 공식 문서 (2026-12):
//   Unified Login: 새 연동에 권장, 비즈니스 포트폴리오 필요, 호스트 graph.facebook.com (v27.0)
//   계정 ID: GET /me/assigned_instagram_accounts?fields=id,username       - unified-login/authentication
//   계정 인사이트 views: period=day, metric_type=total_value, since/until, 최대 48시간 지연 - instagram-user/insights
//   게시글 인사이트 views, shares (피드·릴스)                              - instagram-media/insights
import type { Collector, PostFormat, PostSnapshot } from './types.ts';
import { TRACK_DAYS } from './types.ts';

const GRAPH = 'https://graph.facebook.com/v27.0';
const DAY_MS = 86_400_000;
const MAX_PAGES = 20;
const INSIGHT_CONCURRENCY = 4;
// 계정 조회수는 최대 48시간 늦게 확정된다. 지난 이틀 치를 매일 다시 받아 고친다.
const CORRECTION_DAYS = 2;
// 읽기 권한만 허용한다.
export const ALLOWED_SCOPES = ['instagram_basic', 'instagram_manage_insights'];

const MEDIA_FIELDS_FULL = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count';
const MEDIA_FIELDS_BASIC = 'id,media_type,permalink,timestamp,like_count,comments_count';

export class GraphError extends Error {
  constructor(readonly path: string, readonly status: number, readonly code: number | undefined, message: string) {
    super(`Instagram ${path} ${status}${code ? ` (code ${code})` : ''}: ${message}`);
  }
}

// 앱 시크릿이 있으면 appsecret_proof 를 붙인다. 메타 앱에서 "앱 시크릿 요구"를 켜 두면
// 토큰만 새어 나가서는 API 를 부를 수 없다.
async function proofOf(token: string, appSecret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(token)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// deno-lint-ignore no-explicit-any
type Graph = (path: string, params?: Record<string, string>) => Promise<any>;

function graphClient(token: string, proof: string | null): Graph {
  return async (path, params = {}) => {
    const url = new URL(`${GRAPH}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('access_token', token);
    if (proof) url.searchParams.set('appsecret_proof', proof);
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.error) {
      const code = body?.error?.code;
      // 190: 토큰이 만료·폐기됨. 사람이 할 일을 바로 알 수 있게 바꿔 말한다.
      if (code === 190) {
        throw new GraphError(path, res.status, code, '토큰이 만료되었거나 폐기됨: 새 토큰을 발급해 Supabase 비밀 값 INSTAGRAM_TOKEN 을 바꿔 주세요');
      }
      throw new GraphError(path, res.status, code, body?.error?.message ?? 'unknown error');
    }
    return body;
  };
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

// ---------- 권한·계정 ----------
// 토큰에 읽기 외 권한이 있으면 쓰지 않는다. 권한 목록을 못 읽으면 경고만 남긴다.
async function checkScopes(graph: Graph, warnings: string[]): Promise<void> {
  let body;
  try {
    body = await graph('me/permissions');
  } catch (e) {
    if (e instanceof GraphError && e.code === 190) throw e;
    warnings.push(`토큰 권한 목록을 확인하지 못함: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const granted: string[] = (body.data ?? [])
    .filter((p: { status?: string }) => p.status === 'granted')
    .map((p: { permission: string }) => p.permission);
  const extra = granted.filter((p) => !ALLOWED_SCOPES.includes(p));
  if (extra.length) {
    throw new Error(`토큰에 읽기 외 권한(${extra.join(', ')})이 있어 사용하지 않음: 이 토큰을 폐기하고 읽기 권한 두 개만으로 다시 발급해 주세요`);
  }
}

async function accountId(graph: Graph, wanted: string | undefined): Promise<string> {
  const body = await graph('me/assigned_instagram_accounts', { fields: 'id,username' });
  const accounts: { id: string; username?: string }[] = body.data ?? [];
  if (wanted) {
    const hit = accounts.find((a) => a.username === wanted.replace(/^@/, ''));
    if (!hit) throw new Error(`토큰에 연결된 인스타그램 계정 중 ${wanted} 이(가) 없음`);
    return hit.id;
  }
  if (accounts.length === 1) return accounts[0].id;
  if (accounts.length === 0) throw new Error('토큰에 연결된 인스타그램 계정이 없음: 토큰 발급 때 계정을 선택했는지 확인해 주세요');
  throw new Error('토큰에 인스타그램 계정이 여러 개 연결됨: Supabase 비밀 값 INSTAGRAM_ACCOUNT 에 수집할 사용자 이름을 넣어 주세요');
}

// ---------- 게시글 ----------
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

// ---------- 계정 ----------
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
  const token = ctx.secret('INSTAGRAM_TOKEN');
  const appSecret = Deno.env.get('INSTAGRAM_APP_SECRET');
  const graph = graphClient(token, appSecret ? await proofOf(token, appSecret) : null);

  await checkScopes(graph, warnings);
  const igId = await accountId(graph, Deno.env.get('INSTAGRAM_ACCOUNT'));
  const me = await graph(igId, { fields: 'followers_count' });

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
