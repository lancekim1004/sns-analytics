// 유튜브 수집기 (YouTube Data API v3).
// 연결: 사람이 연결 주소(GET .../collect/youtube)를 한 번 열어 채널 주인 구글 계정으로 "허용"을 누르면,
//   connectYouTube 가 갱신 토큰(refresh token)을 받아 Vault 에 둔다. 토큰은 화면에 나오지 않는다.
//   수집할 때마다 갱신 토큰으로 1시간짜리 접근 토큰을 새로 받는다. 이것이 정책의 "30일마다 허용 여부 확인"도 겸한다.
//   API 키(허용 없이 받는 공개 수치)는 쓰지 않는다. 그렇게 받은 통계는 30일까지만 보관할 수 있어서다.
// 권한: 읽기 전용 두 개만. youtube.readonly(채널·영상 수치, 필수)와 yt-analytics.readonly(분석 보고서, 선택).
//   이 밖의 권한이 섞이면 토큰을 저장하지도 쓰지도 않는다. 분석 권한을 끄고 허용하면 분석 보고서만 건너뛴다.
// 확인한 공식 문서 (2026-12):
//   앱은 일반(External) 앱을 프로덕션(In production)으로 게시해 쓴다 - support.google.com/cloud/answer/15549945
//     External·프로덕션 앱은 구글 계정이 있는 누구나 허용 가능(브랜드 계정 채널도 연결됨을 2026-12-13 직접 확인)
//     7일 만료는 "테스트" 상태에만 적용. 개인 모드는 만든 계정만 허용 가능해 브랜드 계정이 거절됨
//     100명 미만이 쓰는 앱은 검수 없이 "확인되지 않은 앱" 경고를 넘겨 사용 가능 - support.google.com/cloud/answer/13464323
//   권한 창 accounts.google.com/o/oauth2/v2/auth (access_type=offline, prompt=consent),
//   코드 교환·갱신 oauth2.googleapis.com/token
//     - developers.google.com/identity/protocols/oauth2/web-server
//   갱신 토큰은 6개월 안 쓰거나 사람이 권한을 끊으면 무효 - developers.google.com/identity/protocols/oauth2
//   보관 규칙 - developers.google.com/youtube/terms/developer-policies
//     본인 허용으로 받은 조회수 같은 통계는 필요한 동안 보관 가능, 30일마다 허용 여부와 영상 삭제 여부 확인(III.E.4.b)
//     허용 없이(API 키) 받은 통계는 30일까지만(III.E.4.b, d)
//     사람이 구글 보안 설정에서 권한을 끊으면 30일 안에 저장한 유튜브 기록을 지워야 함(III.D.2.3)
//     지난 값은 시점을 함께 보여 주면 표시 가능(III.E.4.f)
//   분석 보고서 GET youtubeanalytics.googleapis.com/v2/reports (ids=channel==MINE, 날짜 YYYY-MM-DD)
//     - developers.google.com/youtube/analytics/reference/reports/query
//     영상별 평균 시청: dimensions=video, sort=-views, maxResults<=200, averageViewDuration·averageViewPercentage
//     유입 경로: dimensions=insightTrafficSourceType, filters=video==ID(영상 하나), 수치는 views
//     - developers.google.com/youtube/analytics/channel_reports
//     최근 며칠은 아직 집계되지 않아 비어 있을 수 있다(정확한 기간은 문서에 없음).
//     노출수·클릭률은 API 에 없다(유튜브 스튜디오에서만).
import type { Collector, CollectorContext, PostSnapshot, StoredToken } from './types.ts';
import { SCOPE_DAYS } from './types.ts';
import { saveWithRetry } from './meta_token.ts';
import { type ConnectDeps, signState, stateOk, text } from './connect.ts';

const API = 'https://www.googleapis.com/youtube/v3';
const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
export const READ_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
export const ANALYTICS_SCOPE = 'https://www.googleapis.com/auth/yt-analytics.readonly';
const ALLOWED_SCOPES = [READ_SCOPE, ANALYTICS_SCOPE];
const ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2/reports';
// 유입 경로는 영상마다 한 번씩 부른다. 최근 글부터 이만큼만.
const MAX_TRAFFIC_VIDEOS = 50;
const MAX_PAGES = 20;
// 쇼츠 최대 길이 3분. Data API 에 쇼츠 표시가 없어 길이로 추정한다.
const SHORT_MAX_SECONDS = 180;

const NOT_CONNECTED = '유튜브가 아직 연결되지 않음: 안내서의 연결 주소를 열어 "허용"을 눌러 주세요';
const DISCONNECTED = '유튜브 연결이 끊겼음(권한 해제 또는 6개월 미사용): 안내서의 연결 주소를 다시 열어 주세요';
const CODE_EXPIRED = '연결 요청이 만료되었음: 연결 주소를 처음부터 다시 열어 주세요';

async function call(path: string, params: Record<string, string>, bearer: string) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube ${path} ${res.status}: ${body?.error?.message ?? 'unknown error'}`);
  return body;
}

// ---------- 연결과 토큰 ----------
interface Client {
  id: string;
  secret: string;
}

function clientOf(secret: (name: string) => string): Client {
  return { id: secret('YOUTUBE_CLIENT_ID'), secret: secret('YOUTUBE_CLIENT_SECRET') };
}

async function tokenCall(form: Record<string, string>, invalidGrant: string) {
  const res = await fetch(TOKEN, { method: 'POST', body: new URLSearchParams(form), signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (body?.error === 'invalid_grant') throw new Error(invalidGrant);
    throw new Error(`Google token ${res.status}: ${body?.error_description ?? body?.error ?? 'unknown error'}`);
  }
  return body;
}

// 구글은 사람이 권한 창에서 일부 권한만 고르게 한다. 받은 권한을 매번 확인한다.
function checkScopes(granted: string | undefined): string[] {
  const scopes = (granted ?? '').split(' ').filter(Boolean);
  const extra = scopes.filter((s) => !ALLOWED_SCOPES.includes(s));
  if (extra.length) throw new Error(`토큰에 읽기 외 권한(${extra.join(', ')})이 있어 사용하지 않음`);
  if (!scopes.includes(READ_SCOPE)) throw new Error('유튜브 읽기 권한이 빠져 있음: 연결 주소를 다시 열어 체크 상자를 켜고 허용해 주세요');
  return scopes;
}

async function myChannel(bearer: string) {
  const body = await call('channels', { part: 'snippet,statistics,contentDetails', mine: 'true' }, bearer);
  const ch = body.items?.[0];
  if (!ch) throw new Error('이 구글 계정에 유튜브 채널이 없음: 권한 창에서 채널을 고르는 화면이 나오면 수집할 채널을 골라 주세요');
  return ch;
}

// 사람이 비밀 값에 넣은 채널(핸들 또는 UC 로 시작하는 ID)과 허용한 채널이 같은지 ID 로 비교한다.
async function configuredChannelId(wanted: string, bearer: string): Promise<string | null> {
  if (/^UC[\w-]{22}$/.test(wanted)) return wanted;
  const body = await call('channels', { part: 'id', forHandle: wanted }, bearer);
  return body.items?.[0]?.id ?? null;
}

// 연결 주소. 코드 없이 열면 구글 권한 창으로 보내고, 허용 후 돌아오면 갱신 토큰을 받아 저장한다.
// 누구나 허용할 수 있는 앱이라, 허용한 채널이 YOUTUBE_CHANNEL 과 다르면 저장하지 않는다.
export async function connectYouTube(url: URL, deps: ConnectDeps): Promise<Response> {
  const now = Date.now();
  try {
    const client = clientOf(deps.secret);
    if (url.searchParams.get('error')) return text('유튜브 연결을 취소했습니다. 다시 하려면 연결 주소를 다시 열어 주세요.');

    const code = url.searchParams.get('code');
    if (!code) {
      const authorize = new URL(AUTHORIZE);
      for (const [k, v] of Object.entries({
        client_id: client.id,
        redirect_uri: deps.redirectUri,
        response_type: 'code',
        scope: ALLOWED_SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        state: await signState(client.secret, 'youtube', now),
      })) authorize.searchParams.set(k, v);
      return new Response(null, { status: 302, headers: { Location: authorize.toString() } });
    }
    if (!await stateOk(client.secret, 'youtube', url.searchParams.get('state'), now)) {
      return text('연결 요청이 만료되었거나 올바르지 않습니다. 연결 주소를 처음부터 다시 열어 주세요.', 400);
    }

    const body = await tokenCall({
      code,
      client_id: client.id,
      client_secret: client.secret,
      redirect_uri: deps.redirectUri,
      grant_type: 'authorization_code',
    }, CODE_EXPIRED);
    if (!body.refresh_token) throw new Error('구글이 갱신 토큰을 주지 않음: 연결 주소를 처음부터 다시 열어 주세요');
    const scopes = checkScopes(body.scope);
    const ch = await myChannel(body.access_token);
    const wanted = deps.secret('YOUTUBE_CHANNEL');
    if (await configuredChannelId(wanted, body.access_token) !== ch.id) {
      throw new Error(`허용한 채널(${ch.snippet?.title ?? ch.id})이 YOUTUBE_CHANNEL(${wanted})과 다름: 권한 창에서 수집할 채널을 골라 주세요`);
    }
    await deps.saveToken({
      accessToken: body.refresh_token,
      userId: ch.id,
      username: ch.snippet?.title ?? null,
      scopes,
      expiresAt: 'infinity',
      refreshedAt: new Date(now).toISOString(),
    });
    const analytics = scopes.includes(ANALYTICS_SCOPE)
      ? '분석 보고서(유입 경로, 평균 시청 시간)도 내일 아침 수집부터 받습니다.'
      : '분석 보고서 권한은 허용하지 않아서 유입 경로와 평균 시청 시간은 받지 않습니다. 받으려면 연결 주소를 다시 열어 두 체크 상자를 모두 켜 주세요.';
    return text(`유튜브 연결 완료: ${ch.snippet?.title ?? ch.id}\n${analytics}\n이 창은 닫아도 됩니다.`);
  } catch (e) {
    // 사람이 화면 문장을 옮겨 적지 않아도 함수 기록에서 이유를 볼 수 있게 남긴다(비밀 값은 가린다).
    const reason = deps.redact(e instanceof Error ? e.message : String(e));
    console.error(`유튜브 연결 실패: ${reason}`);
    return text(`유튜브 연결 실패: ${reason}`, 400);
  }
}

// 저장된 갱신 토큰으로 접근 토큰을 받는다. 구글이 새 갱신 토큰을 주면 바꿔 저장한다.
async function accessToken(ctx: CollectorContext, stored: StoredToken): Promise<{ bearer: string; scopes: string[]; token: StoredToken }> {
  const client = clientOf(ctx.secret);
  const body = await tokenCall({
    grant_type: 'refresh_token',
    refresh_token: stored.accessToken,
    client_id: client.id,
    client_secret: client.secret,
  }, DISCONNECTED);
  const scopes = checkScopes(body.scope);
  const rotated = body.refresh_token && body.refresh_token !== stored.accessToken;
  if (!rotated && scopes.join() === stored.scopes.join()) return { bearer: body.access_token, scopes, token: stored };
  const token = {
    ...stored,
    accessToken: body.refresh_token ?? stored.accessToken,
    scopes,
    refreshedAt: rotated ? new Date().toISOString() : stored.refreshedAt,
  };
  await saveWithRetry(ctx, token);
  return { bearer: body.access_token, scopes, token };
}

// 연결한 채널이 그대로인지 매번 ID 로 확인한다. 이름이 바뀌었으면 기록에 남기고 저장된 이름을 고친다
// (브랜드 계정의 다른 관리자가 채널 이름을 바꾼 일이 있어서, 바뀐 때를 알 수 있게).
async function checkChannel(ctx: CollectorContext, token: StoredToken, ch: { id: string; snippet?: { title?: string } }, warnings: string[]) {
  if (ch.id !== token.userId) {
    throw new Error(`허용된 채널(${ch.snippet?.title ?? ch.id})이 연결할 때의 채널과 다름: 연결 주소를 다시 열어 수집할 채널로 허용해 주세요`);
  }
  const title = ch.snippet?.title ?? null;
  if (title === token.username) return;
  warnings.push(`유튜브 채널 이름이 바뀜: ${token.username ?? '(없음)'} → ${title ?? '(없음)'}`);
  await saveWithRetry(ctx, { ...token, username: title });
}

// 분석 보고서 한 장. 응답의 열 이름으로 줄을 객체로 바꾼다.
async function report(params: Record<string, string>, bearer: string): Promise<Record<string, string | number>[]> {
  const url = new URL(ANALYTICS);
  url.searchParams.set('ids', 'channel==MINE');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube 분석 ${res.status}: ${body?.error?.message ?? 'unknown error'}`);
  const names: string[] = (body.columnHeaders ?? []).map((h: { name: string }) => h.name);
  return (body.rows ?? []).map((row: (string | number)[]) => Object.fromEntries(names.map((n, i) => [n, row[i]])));
}

const koreaDate = (iso: string) => new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(0, 10);

// 게시일부터 오늘까지의 영상별 평균 시청과 유입 경로. 실패해도 기본 수치 수집은 그대로 둔다.
async function addAnalytics(posts: PostSnapshot[], today: string, bearer: string, warnings: string[]) {
  if (!posts.length) return;
  try {
    const rows = await report({
      startDate: posts.map((p) => koreaDate(p.publishedAt)).sort()[0],
      endDate: today,
      metrics: 'views,averageViewDuration,averageViewPercentage',
      dimensions: 'video',
      sort: '-views',
      maxResults: '200',
    }, bearer);
    const byId = new Map(rows.map((r) => [String(r.video), r]));
    for (const p of posts) {
      const r = byId.get(p.externalId);
      if (!r) continue;
      p.avgWatchMs = Math.round(Number(r.averageViewDuration) * 1000);
      p.avgViewPct = Number(r.averageViewPercentage);
    }
  } catch (e) {
    warnings.push(`유튜브 평균 시청 시간을 받지 못함: ${e instanceof Error ? e.message : String(e)}`);
  }
  const failures: string[] = [];
  for (const p of posts.slice(0, MAX_TRAFFIC_VIDEOS)) {
    try {
      const rows = await report({
        startDate: koreaDate(p.publishedAt),
        endDate: today,
        metrics: 'views',
        dimensions: 'insightTrafficSourceType',
        filters: `video==${p.externalId}`,
      }, bearer);
      p.traffic = rows.map((r) => ({ source: String(r.insightTrafficSourceType), views: Number(r.views) })).filter((t) => t.views > 0);
    } catch (e) {
      failures.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (failures.length) warnings.push(`유튜브 영상 ${failures.length}개의 유입 경로를 받지 못함: ${failures[0]}`);
  if (posts.length > MAX_TRAFFIC_VIDEOS) warnings.push(`유튜브 유입 경로는 최근 영상 ${MAX_TRAFFIC_VIDEOS}개만 받음`);
}

// ---------- 수집 ----------
function toInt(value: string | undefined): number | null {
  return value === undefined ? null : Number(value);
}

function durationSeconds(iso: string): number {
  const m = iso.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return Number.POSITIVE_INFINITY;
  const [, d, h, min, s] = m.map((x) => Number(x ?? 0));
  return ((d * 24 + h) * 60 + min) * 60 + s;
}

// 업로드 목록은 최신순이다. 날짜가 있는 항목이 모두 기준일보다 오래된 쪽이 나오면 멈춘다.
// 비공개·삭제 영상은 날짜가 없어서 판단에서 뺀다.
async function recentVideoIds(uploads: string, days: number, bearer: string, warnings: string[]): Promise<string[]> {
  const cutoff = Date.now() - days * 86_400_000;
  const ids = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await call('playlistItems', {
      part: 'contentDetails',
      playlistId: uploads,
      maxResults: '50',
      ...(pageToken ? { pageToken } : {}),
    }, bearer);
    let dated = 0;
    let recent = 0;
    for (const item of body.items ?? []) {
      const published = item.contentDetails?.videoPublishedAt;
      if (!published) continue;
      dated++;
      if (Date.parse(published) < cutoff) continue;
      recent++;
      ids.add(item.contentDetails.videoId);
    }
    pageToken = body.nextPageToken;
    if (!pageToken || (dated > 0 && recent === 0)) return [...ids];
  }
  warnings.push(`YouTube 업로드 목록을 ${MAX_PAGES}쪽까지만 읽음`);
  return [...ids];
}

export const collectYouTube: Collector = async (ctx) => {
  const warnings: string[] = [];
  const stored = await ctx.loadToken();
  if (!stored) throw new Error(NOT_CONNECTED);
  const { bearer, scopes, token } = await accessToken(ctx, stored);
  const ch = await myChannel(bearer);
  await checkChannel(ctx, token, ch, warnings);

  const ids = await recentVideoIds(ch.contentDetails.relatedPlaylists.uploads, SCOPE_DAYS[ctx.scope], bearer, warnings);
  const posts: PostSnapshot[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const body = await call('videos', {
      part: 'snippet,statistics,contentDetails',
      id: ids.slice(i, i + 50).join(','),
    }, bearer);
    for (const v of body.items ?? []) {
      // 예정·진행 중인 방송은 길이와 수치가 확정되지 않아 끝난 뒤부터 기록한다.
      if (v.snippet.liveBroadcastContent !== 'none') continue;
      posts.push({
        externalId: v.id,
        title: v.snippet.title,
        url: `https://www.youtube.com/watch?v=${v.id}`,
        publishedAt: v.snippet.publishedAt,
        format: durationSeconds(v.contentDetails.duration) <= SHORT_MAX_SECONDS ? 'short' : 'video',
        views: toInt(v.statistics.viewCount),
        likes: toInt(v.statistics.likeCount),
        comments: toInt(v.statistics.commentCount),
        shares: null,
      });
    }
  }

  // 분석 보고서는 하루 단위로 집계되어 매일 아침 수집에서만 받는다.
  if (ctx.scope === 'full' && scopes.includes(ANALYTICS_SCOPE)) {
    posts.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
    await addAnalytics(posts, ctx.today, bearer, warnings);
  }

  return {
    account: {
      followers: ch.statistics.hiddenSubscriberCount ? null : toInt(ch.statistics.subscriberCount),
      totalViews: toInt(ch.statistics.viewCount),
      viewsDay: null,
    },
    posts,
    warnings,
  };
};
