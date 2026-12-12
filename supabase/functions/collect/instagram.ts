// 인스타그램 수집기 (Instagram API with Instagram Login, graph.instagram.com).
// 권한: instagram_business_basic, instagram_business_manage_insights (읽기 전용).
// 확인한 공식 문서 (2026-12):
//   /me 필드 user_id, username, followers_count  - instagram-api-with-instagram-login/get-started
//   게시글 인사이트 views, shares (피드·릴스)      - reference/instagram-media/insights
//   계정 인사이트 views: period=day, metric_type=total_value, since/until 유닉스 시각, 최대 48시간 지연
//   토큰 갱신 refresh_access_token: 24시간 이상 지난 유효 토큰, 갱신 후 60일
import type { Collector, CollectorContext, PostFormat, PostSnapshot, StoredToken } from './types.ts';
import { TRACK_DAYS } from './types.ts';

export const GRAPH = 'https://graph.instagram.com';
export const GRAPH_VERSION = 'v27.0';
const DAY_MS = 86_400_000;
const MAX_PAGES = 20;
const INSIGHT_CONCURRENCY = 4;
// 만료까지 50일 미만이면(마지막 갱신 후 약 10일) 갱신한다. 매일 실행되니 하루 이틀 실패해도 여유가 있다.
const REFRESH_WHEN_LEFT_MS = 50 * DAY_MS;
// 메타는 발급 후 24시간이 지나야 갱신을 받는다. 예약 시각이 조금 흔들려도 되게 1시간 여유를 둔다.
const MIN_TOKEN_AGE_MS = 25 * 3_600_000;
// 계정 조회수는 최대 48시간 늦게 확정된다. 지난 이틀 치를 매일 다시 받아 고친다.
const CORRECTION_DAYS = 2;

// 캡션과 media_product_type 은 문서에 "Facebook 로그인 전용"으로 적혀 있어 실패하면 기본 필드로 다시 받는다.
const MEDIA_FIELDS_FULL = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count';
const MEDIA_FIELDS_BASIC = 'id,media_type,permalink,timestamp,like_count,comments_count';

export class GraphError extends Error {
  constructor(readonly path: string, readonly status: number, readonly code: number | undefined, message: string) {
    super(`Instagram ${path} ${status}${code ? ` (code ${code})` : ''}: ${message}`);
  }
}

export async function graph(path: string, params: Record<string, string>, token: string) {
  const url = new URL(`${GRAPH}/${GRAPH_VERSION}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  return getJson(url, path);
}

async function getJson(url: URL | string, path: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error) {
    throw new GraphError(path, res.status, body?.error?.code, body?.error?.message ?? 'unknown error');
  }
  return body;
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
  const first = caption?.split('\n').map((l) => l.trim()).find(Boolean);
  return first ?? null;
}

// ---------- 토큰 ----------
async function usableToken(ctx: CollectorContext, warnings: string[]): Promise<StoredToken> {
  const token = await ctx.loadToken();
  if (!token) throw new Error('인스타그램이 아직 연결되지 않음: 대시보드에서 연결하기를 눌러 주세요');
  const now = Date.now();
  if (Date.parse(token.expiresAt) <= now) {
    throw new Error('인스타그램 연결이 만료됨: 대시보드에서 연결하기를 다시 눌러 주세요');
  }
  const due = Date.parse(token.expiresAt) - now < REFRESH_WHEN_LEFT_MS;
  const oldEnough = now - Date.parse(token.refreshedAt) >= MIN_TOKEN_AGE_MS;
  if (!due || !oldEnough) return token;

  let refreshed: StoredToken;
  try {
    const url = new URL(`${GRAPH}/refresh_access_token`);
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', token.accessToken);
    const body = await getJson(url, 'refresh_access_token');
    if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
      throw new Error('갱신 응답에 토큰이나 만료 시간이 없음');
    }
    refreshed = {
      ...token,
      accessToken: body.access_token,
      expiresAt: new Date(now + body.expires_in * 1000).toISOString(),
      refreshedAt: new Date(now).toISOString(),
    };
  } catch (e) {
    // 메타가 갱신을 거절함: 기존 토큰은 아직 유효하니 수집은 계속한다.
    const left = Math.floor((Date.parse(token.expiresAt) - now) / DAY_MS);
    warnings.push(`토큰 자동 갱신 실패 (만료까지 ${left}일): ${e instanceof Error ? e.message : String(e)}`);
    return token;
  }
  // 새 토큰을 받았는데 저장을 못 하면 기존 토큰이 무효가 됐을 수 있다. 한 번 더 시도하고, 안 되면 실패로 알린다.
  try {
    await ctx.saveToken(refreshed);
  } catch {
    try {
      await ctx.saveToken(refreshed);
    } catch (e) {
      throw new Error(`갱신한 토큰을 저장하지 못함, 다시 연결이 필요할 수 있음: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return refreshed;
}

// ---------- 게시글 ----------
async function recentMedia(token: string, warnings: string[]): Promise<Media[]> {
  const cutoff = Date.now() - TRACK_DAYS * DAY_MS;
  let fields = MEDIA_FIELDS_FULL;
  const out: Media[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params: Record<string, string> = { fields, limit: '50' };
    if (after) params.after = after;
    let body;
    try {
      body = await graph('me/media', params, token);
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
    const recent = items.filter((m) => Date.parse(m.timestamp) >= cutoff && m.media_product_type !== 'STORY');
    out.push(...recent);
    after = body.paging?.cursors?.after;
    // 최신순이라 쪽의 마지막 글이 기준일보다 오래됐으면 그 뒤는 볼 필요가 없다.
    // (맨 위 고정 글이나 스토리처럼 중간에 걸러진 글로는 멈추지 않는다.)
    // 문서 예시에는 paging.next 없이 cursors 만 있어, 한 쪽이 꽉 찼으면 다음 쪽을 더 본다.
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

async function withInsights(media: Media[], token: string, warnings: string[]): Promise<PostSnapshot[]> {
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
        const body = await graph(`${m.id}/insights`, { metric: 'views,shares' }, token);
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
async function dayViews(token: string, kstDay: string): Promise<number | null> {
  const since = Date.parse(`${kstDay}T00:00:00+09:00`) / 1000;
  const body = await graph('me/insights', {
    metric: 'views',
    period: 'day',
    metric_type: 'total_value',
    since: String(since),
    until: String(since + 86_400),
  }, token);
  return metricValue(body.data ?? [], 'views');
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export const collectInstagram: Collector = async (ctx) => {
  const warnings: string[] = [];
  const { accessToken } = await usableToken(ctx, warnings);

  const me = await graph('me', { fields: 'user_id,username,followers_count' }, accessToken);

  // 오늘 줄의 하루 조회수 = 어제(KST) 하루 조회수. 지난 줄은 늦게 확정된 값으로 고친다.
  let viewsDay: number | null = null;
  const viewsDayCorrections: { date: string; viewsDay: number }[] = [];
  try {
    viewsDay = await dayViews(accessToken, addDays(ctx.today, -1));
    for (let back = 1; back <= CORRECTION_DAYS; back++) {
      const rowDate = addDays(ctx.today, -back);
      const v = await dayViews(accessToken, addDays(rowDate, -1));
      if (v != null) viewsDayCorrections.push({ date: rowDate, viewsDay: v });
    }
  } catch (e) {
    warnings.push(`계정 조회수를 받지 못함: ${e instanceof Error ? e.message : String(e)}`);
  }

  const media = await recentMedia(accessToken, warnings);
  const posts = await withInsights(media, accessToken, warnings);

  return {
    account: { followers: me.followers_count ?? null, totalViews: null, viewsDay },
    viewsDayCorrections,
    posts,
    warnings,
  };
};
