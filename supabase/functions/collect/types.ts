export type Platform = 'youtube' | 'instagram' | 'threads';
export type PostFormat = 'video' | 'short' | 'reel' | 'photo' | 'carousel' | 'text';

// null 은 "플랫폼이 이 값을 주지 않음". 0 과 구분한다.
export interface PostSnapshot {
  externalId: string;
  title: string | null;
  url: string;
  publishedAt: string;
  format: PostFormat;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
}

export interface Snapshot {
  account: {
    followers: number | null;
    totalViews: number | null;
    viewsDay: number | null;
  };
  posts: PostSnapshot[];
  // 일부만 실패했을 때의 내용. 비어 있지 않으면 수집 기록이 partial 이 된다.
  warnings: string[];
}

export type ReadSecret = (name: string) => string;

// 플랫폼 수집기는 API 응답을 Snapshot 으로 바꾸는 일만 한다. 저장은 공통 코드가 한다.
export type Collector = (secret: ReadSecret) => Promise<Snapshot>;

// 게시 후 이 기간 안의 게시글만 매일 추적한다.
export const TRACK_DAYS = 90;
