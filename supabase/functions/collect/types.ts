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
  // 플랫폼마다 주는 값이 달라서 없으면 비워 둔다.
  saves?: number | null; // 인스타그램
  reach?: number | null; // 인스타그램
  avgWatchMs?: number | null; // 인스타그램 릴스, 유튜브(분석 권한이 있을 때)
  follows?: number | null; // 인스타그램 피드 글: 이 글을 보고 팔로우한 수
  profileVisits?: number | null; // 인스타그램 피드 글
  skipRate?: number | null; // 인스타그램 릴스: 넘긴 비율(인스타가 준 값 그대로)
  avgViewPct?: number | null; // 유튜브: 평균 시청 비율(유튜브 분석이 준 값 그대로)
  // 유튜브: 유입 경로별 누적 조회수(게시일부터). 분석 권한이 있을 때 매일 아침 수집에서만.
  traffic?: { source: string; views: number }[];
}

// 인스타그램 하루 도달을 팔로워·비팔로워로 나눈 값.
export interface ReachSplit {
  followers: number | null;
  nonFollowers: number | null;
}

export interface Snapshot {
  account: {
    followers: number | null;
    totalViews: number | null;
    viewsDay: number | null;
    reach?: ReachSplit | null;
  };
  // 플랫폼 통계가 늦게 확정될 때 지난 날짜 줄의 하루 값을 고쳐 쓴다(이미 있는 줄만).
  viewsDayCorrections?: { date: string; viewsDay: number | null; reach?: ReachSplit | null }[];
  posts: PostSnapshot[];
  // 일부만 실패했을 때의 내용. 비어 있지 않으면 수집 기록이 partial 이 된다.
  warnings: string[];
}

// 플랫폼 토큰. Vault 에 JSON 으로 저장한다. 값은 로그와 오류 메시지에서 가려진다.
// 유튜브는 accessToken 자리에 갱신 토큰(refresh token)을, userId 에 채널 ID 를 둔다.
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
  // 어느 기간의 게시글을 읽을지. 하루 단위 계정 지표(인스타그램 하루 조회수 등)는 full 에서만 읽는다.
  scope: Scope;
  // Edge Function 비밀 값. 없으면 오류.
  secret: (name: string) => string;
  // 이 플랫폼의 저장된 토큰. 없으면 null.
  loadToken: () => Promise<StoredToken | null>;
  saveToken: (token: StoredToken) => Promise<void>;
}

// 플랫폼 수집기는 API 응답을 Snapshot 으로 바꾸는 일만 한다. 저장은 공통 코드가 한다.
export type Collector = (ctx: CollectorContext) => Promise<Snapshot>;

// 매일 아침 수집(daily)은 90일 안의 모든 글, 매시간 수집(hourly)과 "지금 수집"(manual)은
// 7일 안의 글과 팔로워만 읽는다. 시간 단위 기록은 7일 안의 글에만 쌓인다.
export type RunKind = 'daily' | 'hourly' | 'manual';
export type Scope = 'full' | 'recent';
export const SCOPE_DAYS: Record<Scope, number> = { full: 90, recent: 7 };
export const SCOPE_OF: Record<RunKind, Scope> = { daily: 'full', hourly: 'recent', manual: 'recent' };
