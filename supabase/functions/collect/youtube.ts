import type { Collector, PostSnapshot } from './types.ts';
import { SCOPE_DAYS } from './types.ts';

const API = 'https://www.googleapis.com/youtube/v3';
const MAX_PAGES = 20;
// 쇼츠 최대 길이 3분. Data API 에 쇼츠 표시가 없어 길이로 추정한다.
const SHORT_MAX_SECONDS = 180;

async function call(path: string, params: Record<string, string>, key: string) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('key', key);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube ${path} ${res.status}: ${body?.error?.message ?? 'unknown error'}`);
  return body;
}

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
async function recentVideoIds(uploads: string, days: number, key: string, warnings: string[]): Promise<string[]> {
  const cutoff = Date.now() - days * 86_400_000;
  const ids = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await call('playlistItems', {
      part: 'contentDetails',
      playlistId: uploads,
      maxResults: '50',
      ...(pageToken ? { pageToken } : {}),
    }, key);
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

export const collectYouTube: Collector = async ({ secret, scope }) => {
  const key = secret('YOUTUBE_API_KEY');
  const channel = Deno.env.get('YOUTUBE_CHANNEL');
  if (!channel) throw new Error('비밀 값 YOUTUBE_CHANNEL 이(가) 설정되지 않음');
  const warnings: string[] = [];
  const channelBody = await call('channels', {
    part: 'statistics,contentDetails',
    ...(/^UC[\w-]{22}$/.test(channel) ? { id: channel } : { forHandle: channel }),
  }, key);
  const ch = channelBody.items?.[0];
  if (!ch) throw new Error(`YouTube 채널을 찾지 못함: ${channel}`);

  const ids = await recentVideoIds(ch.contentDetails.relatedPlaylists.uploads, SCOPE_DAYS[scope], key, warnings);
  const posts: PostSnapshot[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const body = await call('videos', {
      part: 'snippet,statistics,contentDetails',
      id: ids.slice(i, i + 50).join(','),
    }, key);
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
