// 알림 규칙. 자료를 받아 보낼 알림 목록만 계산한다(보내기와 저장은 index.ts).
// 유튜브: 정책상 평균·비율로 만든 점수를 쓰지 않는다. 내 영상끼리 같은 시점 조회수를 줄 세운 순위와
//   유튜브가 준 수치만 쓴다 - developers.google.com/youtube/terms/developer-policies-guide

export type Platform = 'youtube' | 'instagram' | 'threads';

export const PLATFORM_NAME: Record<Platform, string> = { youtube: '유튜브', instagram: '인스타그램', threads: '쓰레드' };
const FOLLOWER_WORD: Record<Platform, string> = { youtube: '구독자', instagram: '팔로워', threads: '팔로워' };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 급상승: 올린 지 이 시간 안의 글만, 비교할 지난 글이 이만큼 있어야 판단한다(대시보드 평소 대비와 같은 기준).
export const BREAKOUT_WINDOW_HOURS = 24;
export const MIN_PEERS = 3;
export const BREAKOUT_RATIO = 2;
export const BREAKOUT_MIN_VIEWS = 50;
const DISCONNECTED = /끊겼|만료|폐기|연결되지 않음|다시 연결/;

export interface Post {
  id: number;
  platform: Platform;
  title: string | null;
  published_at: string;
  // 시간 기록(오래된 순)과 가장 최근 하루 기록.
  hourly: { captured_at: string; views: number | null }[];
  latestDaily: { collected_at: string; views: number | null } | null;
}

// 자료에서 읽은 글 한 줄을 규칙이 쓰는 모양으로 바꾼다.
// 메타가 가끔 몇 시간 동안 인사이트를 0으로 준다. 조회수가 있던 글의 0 기록은 받지 못한 값으로 보고 뺀다(저장된 기록은 그대로).
export function postFromRows(p: Omit<Post, 'hourly' | 'latestDaily'> & {
  post_hourly: Post['hourly'];
  post_daily: NonNullable<Post['latestDaily']>[];
}): Post {
  let seen = 0;
  const hourly = [...p.post_hourly]
    .sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at))
    .filter((r) => {
      if (r.views === 0 && seen > 0) return false;
      seen = Math.max(seen, r.views ?? 0);
      return true;
    });
  const daily = [...p.post_daily].sort((a, b) => Date.parse(b.collected_at) - Date.parse(a.collected_at))[0] ?? null;
  return {
    id: p.id,
    platform: p.platform,
    title: p.title,
    published_at: p.published_at,
    hourly,
    latestDaily: daily && daily.views === 0 && seen > 0 ? null : daily,
  };
}

export interface Run {
  id: number;
  platform: Platform;
  status: 'running' | 'success' | 'partial' | 'failed';
  started_at: string;
  error: string | null;
}

export interface Snapshot {
  now: number;
  posts: Post[];
  // 유튜브에서 사라진(삭제·비공개) 영상. 30일 뒤 지우기 전에 알린다.
  goneVideos?: { id: number; title: string | null; gone_at: string }[];
  runs: Run[]; // 최근 것부터
  tokens: { platform: Platform; expires_at: string }[];
  // 플랫폼별 가장 최근 계정 수치와 7일 전 하루 기록.
  accounts: { platform: Platform; followers: number | null; totalViews: number | null }[];
  weekAgo: { platform: Platform; followers: number | null; totalViews: number | null }[];
  daysCollected: number;
}

export type Kind = 'breakout' | 'failure' | 'recovery' | 'expiry' | 'milestone' | 'weekly' | 'purge';

export interface Alert {
  key: string; // 같은 알림을 두 번 보내지 않기 위한 이름
  kind: Kind;
  title: string;
  body: string;
  // 밤에도 보낼지(고장·복구만).
  urgent: boolean;
}

// 이미 기록된 알림. resolved 는 고장이 복구 알림까지 끝났는지.
export type Log = Map<string, { resolved: boolean }>;

const fmt = (n: number) => n.toLocaleString('ko-KR');
const titleOf = (p: Post) => (p.title?.trim() ? `「${p.title.trim().slice(0, 40)}」` : '제목 없는 글');

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const ageHours = (p: Post, at: string) => Math.floor((Date.parse(at) - Date.parse(p.published_at)) / HOUR);

// 올린 지 h 시간째 조회수. 그 시간 칸이 비었으면 한 시간 앞 칸까지 본다(매일 06시 칸은 하루 수집이 채운다).
function viewsAtAge(p: Post, h: number): number | null {
  let found: number | null = null;
  for (const r of p.hourly) {
    const a = ageHours(p, r.captured_at);
    if (a === h || a === h - 1) found = r.views ?? found;
  }
  return found;
}

export function breakouts(s: Snapshot): Alert[] {
  const out: Alert[] = [];
  for (const p of s.posts) {
    if (s.now - Date.parse(p.published_at) > BREAKOUT_WINDOW_HOURS * HOUR) continue;
    const last = p.hourly.at(-1);
    if (!last || last.views == null) continue;
    const h = ageHours(p, last.captured_at);
    if (h < 1) continue;
    const peers = s.posts
      .filter((q) => q.platform === p.platform && q.id !== p.id && Date.parse(q.published_at) < Date.parse(p.published_at))
      .map((q) => viewsAtAge(q, h))
      .filter((v): v is number => v != null);
    if (peers.length < MIN_PEERS || last.views < BREAKOUT_MIN_VIEWS) continue;
    const name = PLATFORM_NAME[p.platform];
    let body: string;
    if (p.platform === 'youtube') {
      const top = Math.max(...peers);
      if (last.views <= top) continue;
      body = `${titleOf(p)} 게시 ${h}시간째 조회 ${fmt(last.views)}회. 지난 영상 ${peers.length}개는 같은 시점에 가장 많아야 ${fmt(top)}회였어요.`;
    } else {
      const usual = median(peers);
      if (last.views < BREAKOUT_RATIO * usual) continue;
      body = `${titleOf(p)} 게시 ${h}시간째 조회 ${fmt(last.views)}회. 지난 글 ${peers.length}개의 같은 시점 가운데 값 ${fmt(Math.round(usual))}회보다 ${(last.views / usual).toFixed(1)}배예요.`;
    }
    out.push({ key: `breakout:${p.id}`, kind: 'breakout', title: `${name} 새 글이 잘 나가고 있어요`, body, urgent: false });
  }
  return out;
}

export function failures(s: Snapshot, log: Log): Alert[] {
  const out: Alert[] = [];
  for (const platform of Object.keys(PLATFORM_NAME) as Platform[]) {
    const runs = s.runs.filter((r) => r.platform === platform && r.status !== 'running');
    if (!runs.length) continue;
    const name = PLATFORM_NAME[platform];
    if (runs[0].status === 'failed') {
      const firstOk = runs.findIndex((r) => r.status !== 'failed');
      const streak = firstOk === -1 ? runs : runs.slice(0, firstOk);
      const disconnected = DISCONNECTED.test(runs[0].error ?? '');
      if (!disconnected && streak.length < 2) continue;
      out.push({
        key: `fail:${platform}:${streak.at(-1)!.id}`,
        kind: 'failure',
        title: disconnected ? `${name} 연결이 끊겼어요` : `${name} 수집이 ${streak.length}번 연속 실패했어요`,
        body: (runs[0].error ?? '이유 없음').slice(0, 160),
        urgent: true,
      });
    } else {
      // 다시 성공했으면, 알렸지만 아직 복구를 알리지 않은 고장마다 한 번 알린다.
      for (const [key, v] of log) {
        if (!key.startsWith(`fail:${platform}:`) || v.resolved) continue;
        out.push({ key: `ok:${key}`, kind: 'recovery', title: `${name} 수집이 다시 정상이에요`, body: '방금 수집에 성공했어요.', urgent: true });
      }
    }
  }
  return out;
}

export function expiries(s: Snapshot): Alert[] {
  const out: Alert[] = [];
  for (const t of s.tokens) {
    const at = Date.parse(t.expires_at);
    if (!Number.isFinite(at)) continue; // 'infinity'
    const days = Math.floor((at - s.now) / DAY);
    if (days < 0 || days > 14) continue;
    const step = days <= 3 ? 3 : 14;
    const name = PLATFORM_NAME[t.platform];
    out.push({
      key: `expiry${step}:${t.platform}:${t.expires_at.slice(0, 10)}`,
      kind: 'expiry',
      title: `${name} 연결이 ${days === 0 ? '오늘' : `${days}일 뒤`} 만료돼요`,
      body: '만료되면 수집이 멈춰요. 안내서대로 다시 연결해 주세요.',
      urgent: false,
    });
  }
  return out;
}

// 사라진 유튜브 영상 기록을 지우는 때: 사라진 뒤 30일이 지난 다음의 첫 정리 실행(매일 20:35 UTC).
// 정리는 DB 예약 작업 private.purge_gone_youtube 가 한다(마이그레이션 youtube_gone_purge). 대시보드도 같은 계산을 쓴다.
export const PURGE_DAYS = 30;
const PURGE_UTC_MINUTES = 20 * 60 + 35;
export const PURGE_NOTICE_DAYS = 3;

export function purgeAt(goneAt: string): number {
  const due = Date.parse(goneAt) + PURGE_DAYS * DAY;
  const day = Math.floor(due / DAY) * DAY;
  const run = day + PURGE_UTC_MINUTES * 60_000;
  return run > due ? run : run + DAY;
}

const koreaWhen = (ms: number) => {
  const d = new Date(ms + 9 * HOUR);
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

export function purgeNotices(s: Snapshot): Alert[] {
  return (s.goneVideos ?? []).flatMap((v) => {
    const at = purgeAt(v.gone_at);
    if (at <= s.now || at - s.now > PURGE_NOTICE_DAYS * DAY) return [];
    return [{
      key: `purge:${v.id}:${v.gone_at.slice(0, 10)}`,
      kind: 'purge' as const,
      title: '유튜브 삭제 영상 기록을 곧 지워요',
      body: `유튜브에서 삭제된 영상${v.title?.trim() ? ` 「${v.title.trim().slice(0, 40)}」` : ''}의 기록(정보, 날짜별·시간별 조회수)을 ${koreaWhen(at)}에 지워요. 유튜브 정책상 삭제된 영상 기록은 30일까지만 둘 수 있어요. 그 전까지 대시보드 게시글 화면 맨 아래에서 볼 수 있어요.`,
      urgent: false,
    }];
  });
}

// 1·2·5 로 시작하는 기록선: 10, 20, 50, 100, …
export function thresholdsUpTo(value: number): number[] {
  const out: number[] = [];
  for (let base = 10; base <= value; base *= 10) {
    for (const m of [1, 2, 5]) if (base * m <= value) out.push(base * m);
  }
  return out;
}

interface Measure {
  id: string;
  value: number;
  text: (t: number) => string;
  title: string;
}

function latestPostViews(p: Post): number | null {
  const h = p.hourly.at(-1);
  const d = p.latestDaily;
  if (h && d) return Date.parse(h.captured_at) >= Date.parse(d.collected_at) ? h.views ?? d.views : d.views ?? h.views;
  return h?.views ?? d?.views ?? null;
}

function measures(s: Snapshot): Measure[] {
  const out: Measure[] = [];
  for (const a of s.accounts) {
    const name = PLATFORM_NAME[a.platform];
    if (a.followers != null) {
      out.push({
        id: `${a.platform}:followers`, value: a.followers, title: `${name} 첫 기록`,
        text: (t) => `${FOLLOWER_WORD[a.platform]}가 처음으로 ${fmt(t)}명을 넘었어요. 지금 ${fmt(a.followers!)}명이에요.`,
      });
    }
    if (a.totalViews != null) {
      out.push({
        id: `${a.platform}:total_views`, value: a.totalViews, title: `${name} 첫 기록`,
        text: (t) => `채널 전체 조회수가 처음으로 ${fmt(t)}회를 넘었어요. 지금 ${fmt(a.totalViews!)}회예요.`,
      });
    }
  }
  for (const p of s.posts) {
    const v = latestPostViews(p);
    if (v == null) continue;
    out.push({
      id: `post:${p.id}`, value: v, title: `${PLATFORM_NAME[p.platform]} 첫 기록`,
      text: (t) => `${titleOf(p)} 조회수가 처음으로 ${fmt(t)}회를 넘었어요. 지금 ${fmt(v)}회예요.`,
    });
  }
  return out;
}

// 넘은 기록선 중 아직 기록되지 않은 것. 한 번에 여러 선을 넘었으면 가장 높은 것만 알리고 나머지는 조용히 기록한다.
export function milestones(s: Snapshot, log: Log): { alerts: Alert[]; silent: string[] } {
  const alerts: Alert[] = [];
  const silent: string[] = [];
  for (const m of measures(s)) {
    const fresh = thresholdsUpTo(m.value).map((t) => ({ t, key: `mile:${m.id}:${t}` })).filter((x) => !log.has(x.key));
    if (!fresh.length) continue;
    const top = fresh.at(-1)!;
    silent.push(...fresh.slice(0, -1).map((x) => x.key));
    alerts.push({ key: top.key, kind: 'milestone', title: m.title, body: m.text(top.t), urgent: false });
  }
  return { alerts, silent };
}

// 처음 켤 때 이미 넘은 기록선은 알리지 않고 기록만 한다.
export function existingMilestoneKeys(s: Snapshot): string[] {
  return measures(s).flatMap((m) => thresholdsUpTo(m.value).map((t) => `mile:${m.id}:${t}`));
}

// 밤 11시부터 아침 8시(한국 시간)까지는 고장·복구만 보낸다.
export function isQuietHour(now: number): boolean {
  const h = new Date(now + 9 * HOUR).getUTCHours();
  return h >= 23 || h < 8;
}

export function weekly(s: Snapshot): Alert {
  const today = new Date(s.now + 9 * HOUR);
  const from = new Date(s.now + 9 * HOUR - 7 * DAY);
  const md = (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  const lines: string[] = [];
  for (const a of s.accounts) {
    const name = PLATFORM_NAME[a.platform];
    const before = s.weekAgo.find((w) => w.platform === a.platform);
    const parts: string[] = [];
    if (a.followers != null) {
      parts.push(`${FOLLOWER_WORD[a.platform]} ${fmt(a.followers)}${before?.followers != null ? ` (지난주 ${fmt(before.followers)})` : ''}`);
    }
    if (a.totalViews != null) {
      parts.push(`전체 조회 ${fmt(a.totalViews)}${before?.totalViews != null ? ` (지난주 ${fmt(before.totalViews)})` : ''}`);
    }
    const week = s.posts.filter((p) => p.platform === a.platform && s.now - Date.parse(p.published_at) <= 7 * DAY);
    const top = week.map((p) => ({ p, v: latestPostViews(p) })).filter((x) => x.v != null).sort((x, y) => y.v! - x.v!)[0];
    parts.push(`새 글 ${week.length}개`);
    if (top) parts.push(`가장 많이 본 글 ${titleOf(top.p)} ${fmt(top.v!)}회`);
    lines.push(`${name}: ${parts.join(', ')}`);
  }
  if (s.daysCollected < 8) lines.push('지난주 비교는 기록이 7일 넘게 쌓인 뒤부터 나와요.');
  return {
    key: `weekly:${today.toISOString().slice(0, 10)}`,
    kind: 'weekly',
    title: `주간 요약 (${md(from)}~${md(new Date(s.now + 9 * HOUR - DAY))})`,
    body: lines.join('\n') || '아직 기록이 없어요.',
    urgent: false,
  };
}
