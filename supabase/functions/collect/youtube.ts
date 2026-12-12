// 유튜브 수집기 (YouTube Data API v3).
// 연결: 사람이 연결 주소(GET .../collect/youtube)를 한 번 열어 채널 주인 구글 계정으로 "허용"을 누르면,
//   connectYouTube 가 갱신 토큰(refresh token)을 받아 Vault 에 둔다. 토큰은 화면에 나오지 않는다.
//   수집할 때마다 갱신 토큰으로 1시간짜리 접근 토큰을 새로 받는다.
//   연결 전에는 API 키(YOUTUBE_API_KEY)로 공개 수치만 읽는다.
// 권한: youtube.readonly 하나(읽기 전용). 이 밖의 권한이 있으면 토큰을 쓰지 않는다.
// 확인한 공식 문서 (2026-12):
//   개인 모드: 만든 구글 계정만 허용 가능, 앱 검수·7일 만료·미확인 앱 화면 없음
//     - support.google.com/cloud/answer/15549945, 15544987
//   권한 창 accounts.google.com/o/oauth2/v2/auth (access_type=offline, prompt=consent),
//   코드 교환·갱신 oauth2.googleapis.com/token
//     - developers.google.com/identity/protocols/oauth2/web-server
//   갱신 토큰은 6개월 안 쓰거나 사람이 권한을 끊으면 무효 - developers.google.com/identity/protocols/oauth2
//   API 키로 받은 통계는 30일까지만 보관 가능(III.E.4.b) - developers.google.com/youtube/terms/developer-policies
import type { Collector, CollectorContext, PostSnapshot, StoredToken } from './types.ts';
import { SCOPE_DAYS } from './types.ts';
import { saveWithRetry } from './meta_token.ts';
import { type ConnectDeps, signState, stateOk, text } from './connect.ts';

const API = 'https://www.googleapis.com/youtube/v3';
const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
export const READ_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const MAX_PAGES = 20;
// 쇼츠 최대 길이 3분. Data API 에 쇼츠 표시가 없어 길이로 추정한다.
const SHORT_MAX_SECONDS = 180;

const DISCONNECTED = '유튜브 연결이 끊겼음(권한 해제 또는 6개월 미사용): 안내서의 연결 주소를 다시 열어 주세요';
const CODE_EXPIRED = '연결 요청이 만료되었음: 연결 주소를 처음부터 다시 열어 주세요';

type Auth = { key: string } | { bearer: string };

async function call(path: string, params: Record<string, string>, auth: Auth) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if ('key' in auth) url.searchParams.set('key', auth.key);
  const headers: Record<string, string> = 'bearer' in auth ? { Authorization: `Bearer ${auth.bearer}` } : {};
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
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
  const extra = scopes.filter((s) => s !== READ_SCOPE);
  if (extra.length) throw new Error(`토큰에 읽기 외 권한(${extra.join(', ')})이 있어 사용하지 않음`);
  if (!scopes.includes(READ_SCOPE)) throw new Error('유튜브 읽기 권한이 빠져 있음: 연결 주소를 다시 열어 체크 상자를 켜고 허용해 주세요');
  return scopes;
}

async function myChannel(auth: Auth) {
  const body = await call('channels', { part: 'snippet,statistics,contentDetails', mine: 'true' }, auth);
  const ch = body.items?.[0];
  if (!ch) throw new Error('이 구글 계정에 유튜브 채널이 없음: 권한 창에서 채널을 고르는 화면이 나오면 수집할 채널을 골라 주세요');
  return ch;
}

// 사람이 비밀 값에 넣은 채널(핸들 또는 UC 로 시작하는 ID)과 허용한 채널이 같은지 ID 로 비교한다.
async function configuredChannelId(wanted: string, auth: Auth): Promise<string | null> {
  if (/^UC[\w-]{22}$/.test(wanted)) return wanted;
  const body = await call('channels', { part: 'id', forHandle: wanted }, auth);
  return body.items?.[0]?.id ?? null;
}

// 연결 주소. 코드 없이 열면 구글 권한 창으로 보내고, 허용 후 돌아오면 갱신 토큰을 받아 저장한다.
// 개인 모드 앱은 만든 구글 계정만 허용할 수 있다. 그래도 허용한 채널이 YOUTUBE_CHANNEL 과 다르면 저장하지 않는다.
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
        scope: READ_SCOPE,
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
    const auth = { bearer: body.access_token };
    const ch = await myChannel(auth);
    const wanted = deps.secret('YOUTUBE_CHANNEL');
    if (await configuredChannelId(wanted, auth) !== ch.id) {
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
    return text(`유튜브 연결 완료: ${ch.snippet?.title ?? ch.id}\n이 창은 닫아도 됩니다.`);
  } catch (e) {
    // 사람이 화면 문장을 옮겨 적지 않아도 함수 기록에서 이유를 볼 수 있게 남긴다(비밀 값은 가린다).
    const reason = deps.redact(e instanceof Error ? e.message : String(e));
    console.error(`유튜브 연결 실패: ${reason}`);
    return text(`유튜브 연결 실패: ${reason}`, 400);
  }
}

// 저장된 갱신 토큰으로 접근 토큰을 받는다. 구글이 새 갱신 토큰을 주면 바꿔 저장한다.
async function accessToken(ctx: CollectorContext, stored: StoredToken): Promise<string> {
  const client = clientOf(ctx.secret);
  const body = await tokenCall({
    grant_type: 'refresh_token',
    refresh_token: stored.accessToken,
    client_id: client.id,
    client_secret: client.secret,
  }, DISCONNECTED);
  const scopes = checkScopes(body.scope);
  const rotated = body.refresh_token && body.refresh_token !== stored.accessToken;
  if (rotated || scopes.join() !== stored.scopes.join()) {
    await saveWithRetry(ctx, {
      ...stored,
      accessToken: body.refresh_token ?? stored.accessToken,
      scopes,
      refreshedAt: rotated ? new Date().toISOString() : stored.refreshedAt,
    });
  }
  return body.access_token;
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
async function recentVideoIds(uploads: string, days: number, auth: Auth, warnings: string[]): Promise<string[]> {
  const cutoff = Date.now() - days * 86_400_000;
  const ids = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await call('playlistItems', {
      part: 'contentDetails',
      playlistId: uploads,
      maxResults: '50',
      ...(pageToken ? { pageToken } : {}),
    }, auth);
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

// 연결 전 방식: API 키로 비밀 값 YOUTUBE_CHANNEL 의 공개 수치를 읽는다.
async function publicChannel(key: string) {
  const channel = Deno.env.get('YOUTUBE_CHANNEL');
  if (!channel) throw new Error('비밀 값 YOUTUBE_CHANNEL 이(가) 설정되지 않음');
  const body = await call('channels', {
    part: 'statistics,contentDetails',
    ...(/^UC[\w-]{22}$/.test(channel) ? { id: channel } : { forHandle: channel }),
  }, { key });
  const ch = body.items?.[0];
  if (!ch) throw new Error(`YouTube 채널을 찾지 못함: ${channel}`);
  return ch;
}

export const collectYouTube: Collector = async (ctx) => {
  const warnings: string[] = [];
  const stored = await ctx.loadToken();
  const auth: Auth = stored ? { bearer: await accessToken(ctx, stored) } : { key: ctx.secret('YOUTUBE_API_KEY') };
  const ch = 'bearer' in auth ? await myChannel(auth) : await publicChannel(auth.key);

  const ids = await recentVideoIds(ch.contentDetails.relatedPlaylists.uploads, SCOPE_DAYS[ctx.scope], auth, warnings);
  const posts: PostSnapshot[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const body = await call('videos', {
      part: 'snippet,statistics,contentDetails',
      id: ids.slice(i, i + 50).join(','),
    }, auth);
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
