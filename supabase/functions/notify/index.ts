import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  type Alert, breakouts, existingMilestoneKeys, expiries, failures, isQuietHour, type Log, milestones, type Platform,
  type Post, purgeNotices, type Snapshot, weekly,
} from './rules.ts';
import { generateVapidKeys, type PushMessage, sendPush, type Subscription, type VapidKeys } from './webpush.ts';

const db = createClient(
  Deno.env.get('SUPABASE_URL')!,
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default,
  { auth: { persistSession: false } },
);

const DASHBOARD_ORIGIN = 'https://lancekim1004.github.io';
const DASHBOARD_URL = `${DASHBOARD_ORIGIN}/sns-analytics/`;
// VAPID 의 연락처(sub). 개인 이메일 대신 공개 안내 페이지 주소를 쓴다.
const VAPID_SUBJECT = `${DASHBOARD_URL}about.html`;
const CORS = {
  'Access-Control-Allow-Origin': DASHBOARD_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Vary': 'Origin',
};
const DAY = 86_400_000;
// 밤사이 쌓인 알림을 아침에 보낼 때 이보다 오래된 것은 빼고 기록만 한다.
const PENDING_MAX_AGE_MS = 2 * DAY;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}

function check<T>(result: { data: T; error: { message: string } | null }, what: string): T {
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  return result.data;
}

// ---------- 열쇠와 보내기 ----------
let keysCache: VapidKeys | null = null;
async function vapidKeys(): Promise<VapidKeys> {
  if (keysCache) return keysCache;
  const candidate = JSON.stringify(await generateVapidKeys());
  const stored = check(await db.rpc('webpush_keys', { candidate }), '열쇠 읽기') as string;
  keysCache = JSON.parse(stored);
  return keysCache!;
}

interface Delivery {
  devices: number;
  ok: number;
  gone: number;
  errors: string[];
}

async function broadcast(message: PushMessage, urgency: 'high' | 'normal'): Promise<Delivery> {
  const subs = check(await db.from('push_subscriptions').select('id, endpoint, p256dh, auth'), '구독 읽기') as
    (Subscription & { id: number })[];
  const keys = await vapidKeys();
  const result: Delivery = { devices: subs.length, ok: 0, gone: 0, errors: [] };
  for (const sub of subs) {
    let r: Awaited<ReturnType<typeof sendPush>>;
    try {
      r = await sendPush(sub, message, keys, VAPID_SUBJECT, urgency);
    } catch (e) {
      r = { error: e instanceof Error ? e.message : String(e) };
    }
    if (r === 'ok') {
      result.ok++;
      await db.from('push_subscriptions').update({ last_success_at: new Date().toISOString(), last_error: null }).eq('id', sub.id);
    } else if (r === 'gone') {
      // 기기에서 알림을 끄거나 앱을 지우면 푸시 서비스가 구독이 없어졌다고 답한다.
      result.gone++;
      await db.from('push_subscriptions').delete().eq('id', sub.id);
    } else {
      result.errors.push(r.error);
      await db.from('push_subscriptions').update({ last_error: r.error }).eq('id', sub.id);
    }
  }
  if (result.errors.length) console.error(`푸시 실패 ${result.errors.length}건: ${result.errors[0]}`);
  return result;
}

const messageOf = (a: { key: string; title: string; body: string }): PushMessage =>
  ({ title: a.title, body: a.body, url: DASHBOARD_URL, tag: a.key });

// ---------- 자료 ----------
function koreaDate(now: number, plusDays = 0) {
  return new Date(now + 9 * 3_600_000 + plusDays * DAY).toISOString().slice(0, 10);
}

async function snapshot(now: number): Promise<Snapshot> {
  const [posts, runs, tokens, hourly, daily, gone] = await Promise.all([
    db.from('posts')
      .select('id, platform, title, published_at, post_hourly(captured_at, views), post_daily(collected_at, views)')
      .gte('published_at', new Date(now - 100 * DAY).toISOString())
      // 플랫폼에서 사라진(삭제·비공개) 글은 급상승 비교, 주간 요약, 첫 기록에서 뺀다.
      .is('gone_at', null),
    db.from('collection_runs').select('id, platform, status, started_at, error')
      .gte('started_at', new Date(now - 4 * DAY).toISOString()).order('started_at', { ascending: false }).limit(500),
    db.from('token_status').select('platform, expires_at'),
    db.from('account_hourly').select('platform, captured_at, followers, total_views')
      .gte('captured_at', new Date(now - 2 * DAY).toISOString()).order('captured_at', { ascending: false }).limit(200),
    db.from('account_daily').select('platform, snapshot_date, followers, total_views').order('snapshot_date', { ascending: false }),
    db.from('posts').select('id, title, gone_at').eq('platform', 'youtube').not('gone_at', 'is', null),
  ]);
  type Row = { platform: Platform; followers: number | null; total_views: number | null };
  const postRows = check(posts, '글 읽기') as (Omit<Post, 'hourly' | 'latestDaily'> & {
    post_hourly: Post['hourly'];
    post_daily: NonNullable<Post['latestDaily']>[];
  })[];
  const hourlyRows = check(hourly, '계정 시간 기록 읽기') as Row[];
  const dailyRows = check(daily, '계정 하루 기록 읽기') as (Row & { snapshot_date: string })[];

  const latest = new Map<Platform, Row>();
  for (const r of [...hourlyRows, ...dailyRows]) if (!latest.has(r.platform)) latest.set(r.platform, r);
  const weekAgoDate = koreaDate(now, -7);
  return {
    now,
    posts: postRows.map((p) => ({
      id: p.id,
      platform: p.platform,
      title: p.title,
      published_at: p.published_at,
      hourly: [...p.post_hourly].sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at)),
      latestDaily: [...p.post_daily].sort((a, b) => Date.parse(b.collected_at) - Date.parse(a.collected_at))[0] ?? null,
    })),
    runs: check(runs, '수집 기록 읽기') as Snapshot['runs'],
    tokens: check(tokens, '연결 상태 읽기') as Snapshot['tokens'],
    accounts: [...latest.values()].map((r) => ({ platform: r.platform, followers: r.followers, totalViews: r.total_views })),
    weekAgo: dailyRows.filter((r) => r.snapshot_date === weekAgoDate)
      .map((r) => ({ platform: r.platform, followers: r.followers, totalViews: r.total_views })),
    daysCollected: new Set(dailyRows.map((r) => r.snapshot_date)).size,
    goneVideos: check(gone, '사라진 영상 읽기') as NonNullable<Snapshot['goneVideos']>,
  };
}

interface LogRow {
  key: string;
  kind: string;
  title: string | null;
  body: string | null;
  urgent: boolean;
  silent: boolean;
  created_at: string;
  sent_at: string | null;
  resolved_at: string | null;
}

async function readLog(): Promise<LogRow[]> {
  return check(await db.from('notifications').select('key, kind, title, body, urgent, silent, created_at, sent_at, resolved_at'), '알림 기록 읽기') as LogRow[];
}

// 여러 줄을 한 번에 쓰면 어느 한 줄에라도 있는 칸은 다른 줄에서 빈 값(null)으로 들어간다.
// 그래서 줄마다 모든 칸을 채운다(조용한 기록과 보낼 알림이 섞이면 urgent 가 빠져 거절되던 문제).
type NewLogRow = Pick<LogRow, 'key' | 'kind'> & Partial<Pick<LogRow, 'title' | 'body' | 'urgent' | 'silent'>>;
async function insertRows(rows: NewLogRow[]) {
  const full = rows.map((r) => ({ title: null, body: null, urgent: false, silent: false, ...r }));
  for (let i = 0; i < full.length; i += 500) {
    check(await db.from('notifications').upsert(full.slice(i, i + 500), { onConflict: 'key', ignoreDuplicates: true }), '알림 기록 쓰기');
  }
}

async function markSent(keys: string[], at: string) {
  if (keys.length) check(await db.from('notifications').update({ sent_at: at }).in('key', keys), '알림 기록 쓰기');
}

// ---------- 매시간 ----------
async function hourly(now: number) {
  const s = await snapshot(now);
  let rows = await readLog();

  // 처음 켤 때 이미 넘은 기록선은 알리지 않고 지난 기록으로 둔다.
  if (!rows.some((r) => r.key === 'seeded')) {
    await insertRows([
      { key: 'seeded', kind: 'system', silent: true },
      ...existingMilestoneKeys(s).map((key) => ({ key, kind: 'milestone', silent: true })),
    ]);
    rows = await readLog();
  }
  const log: Log = new Map(rows.map((r) => [r.key, { resolved: r.resolved_at != null }]));
  const mile = milestones(s, log);
  const fresh = [...failures(s, log), ...breakouts(s), ...expiries(s), ...purgeNotices(s), ...mile.alerts].filter((a) => !log.has(a.key));
  await insertRows([
    ...mile.silent.map((key) => ({ key, kind: 'milestone', silent: true })),
    ...fresh.map((a) => ({ key: a.key, kind: a.kind, title: a.title, body: a.body, urgent: a.urgent })),
  ]);

  const at = new Date(now).toISOString();
  const sent: string[] = [];
  // 고장·복구는 밤에도 바로 하나씩 보낸다.
  for (const a of fresh.filter((x) => x.urgent)) {
    await broadcast(messageOf(a), 'high');
    sent.push(a.key);
    if (a.kind === 'recovery') {
      check(await db.from('notifications').update({ resolved_at: at }).eq('key', a.key.slice('ok:'.length)), '복구 기록');
    }
  }
  await markSent(sent, at);

  // 나머지는 낮에만. 밤사이 쌓인 것까지 모아 보낸다.
  if (isQuietHour(now)) return { sent: sent.length, waiting: fresh.length - sent.length };
  const pending = (await readLog()).filter((r) => !r.sent_at && !r.silent && !r.urgent);
  if (!pending.length) return { sent: sent.length, waiting: 0 };
  // 받을 기기가 없으면 기다렸다가 알림을 켠 뒤에 보낸다.
  const { count, error } = await db.from('push_subscriptions').select('id', { count: 'exact', head: true });
  if (error) throw new Error(`구독 세기: ${error.message}`);
  if (!count) return { sent: sent.length, waiting: pending.length };
  const recent = pending.filter((r) => now - Date.parse(r.created_at) <= PENDING_MAX_AGE_MS)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (recent.length === 1) {
    await broadcast(messageOf({ key: recent[0].key, title: recent[0].title ?? '', body: recent[0].body ?? '' }), 'normal');
  } else if (recent.length > 1) {
    await broadcast({
      title: `새 소식 ${recent.length}건`,
      body: recent.map((r) => `• ${r.title}: ${r.body}`).join('\n').slice(0, 1500),
      url: DASHBOARD_URL,
      tag: `digest:${at}`,
    }, 'normal');
  }
  await markSent(pending.map((r) => r.key), at);
  return { sent: sent.length + recent.length, waiting: 0 };
}

async function weeklySummary(now: number) {
  const a: Alert = weekly(await snapshot(now));
  if ((await readLog()).some((r) => r.key === a.key)) return { sent: 0 };
  await insertRows([{ key: a.key, kind: a.kind, title: a.title, body: a.body }]);
  const d = await broadcast(messageOf(a), 'normal');
  await markSent([a.key], new Date(now).toISOString());
  return { sent: d.ok };
}

// ---------- 대시보드 버튼 ----------
async function ownerOf(req: Request): Promise<Response | null> {
  const jwt = req.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!jwt) return json({ error: '로그인이 필요합니다' }, 401);
  const { data: auth, error } = await db.auth.getUser(jwt);
  if (error || !auth.user) return json({ error: '로그인이 필요합니다' }, 401);
  const { data: owner, error: ownerError } = await db.rpc('is_app_owner', { uid: auth.user.id });
  if (ownerError) return json({ error: ownerError.message }, 500);
  if (owner !== true) return json({ error: '소유자만 쓸 수 있습니다' }, 403);
  return null;
}

async function subscribe(req: Request): Promise<Response> {
  const denied = await ownerOf(req);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const endpoint = body?.endpoint;
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  const okText = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (!okText(endpoint, 1000) || !String(endpoint).startsWith('https://') || !okText(p256dh, 200) || !okText(auth, 100)) {
    return json({ error: '구독 정보가 올바르지 않습니다' }, 400);
  }
  const { error } = await db.from('push_subscriptions').upsert({
    endpoint, p256dh, auth, user_agent: req.headers.get('user-agent')?.slice(0, 300) ?? null,
  }, { onConflict: 'endpoint' });
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true });
}

async function test(req: Request): Promise<Response> {
  const denied = await ownerOf(req);
  if (denied) return denied;
  const d = await broadcast({ title: '시험 알림', body: '알림이 잘 오고 있어요.', url: DASHBOARD_URL, tag: 'test' }, 'high');
  return json(d, d.devices && !d.ok ? 502 : 200);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  try {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET' && /\/key\/?$/.test(url.pathname)) return json({ publicKey: (await vapidKeys()).publicKey });
    if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
    if (/\/subscribe\/?$/.test(url.pathname)) return await subscribe(req);
    if (/\/test\/?$/.test(url.pathname)) return await test(req);

    const candidate = req.headers.get('x-collector-secret');
    if (candidate === null) return json({ error: 'unauthorized' }, 401);
    const { data: authorized, error } = await db.rpc('collector_secret_ok', { candidate });
    if (error) return json({ error: error.message }, 500);
    if (authorized !== true) return json({ error: 'unauthorized' }, 401);
    const { kind } = await req.json().catch(() => ({}));
    const now = Date.now();
    if (kind === 'hourly') return json(await hourly(now));
    if (kind === 'weekly') return json(await weeklySummary(now));
    return json({ error: `unknown kind: ${kind}` }, 400);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`알림 함수 오류: ${message}`);
    return json({ error: message }, 500);
  }
});
