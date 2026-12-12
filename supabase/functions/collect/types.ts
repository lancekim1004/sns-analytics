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
  // 플랫폼 통계가 늦게 확정될 때 지난 날짜 줄의 하루 조회수를 고쳐 쓴다(이미 있는 줄만).
  viewsDayCorrections?: { date: string; viewsDay: number }[];
  posts: PostSnapshot[];
  // 일부만 실패했을 때의 내용. 비어 있지 않으면 수집 기록이 partial 이 된다.
  warnings: string[];
}

// 메타 토큰. Vault 에 JSON 으로 저장한다. 값은 로그와 오류 메시지에서 가려진다.
export interface StoredToken {
  accessToken: string;
  userId: string;
  username: string | null;
  scopes: string[];
  // 만료 기한이 없는 토큰이면 'infinity'.
  expiresAt: string;
  refreshedAt: string;
  // 사람이 비밀 값으로 넣은 원래 토큰의 해시. 비밀 값이 바뀌면 새 토큰으로 갈아탄다.
  seedHash?: string;
}

export interface CollectorContext {
  // 오늘 날짜(KST, YYYY-MM-DD). 저장하는 줄의 날짜와 같다.
  today: string;
  // Edge Function 비밀 값. 없으면 오류.
  secret: (name: string) => string;
  // 이 플랫폼의 저장된 토큰. 없으면 null.
  loadToken: () => Promise<StoredToken | null>;
  saveToken: (token: StoredToken) => Promise<void>;
}

// 플랫폼 수집기는 API 응답을 Snapshot 으로 바꾸는 일만 한다. 저장은 공통 코드가 한다.
export type Collector = (ctx: CollectorContext) => Promise<Snapshot>;

// 게시 후 이 기간 안의 게시글만 매일 추적한다.
export const TRACK_DAYS = 90;
