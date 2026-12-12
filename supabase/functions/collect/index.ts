import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import type { Collector, Platform, RunKind, StoredToken } from './types.ts';
import { SCOPE_OF } from './types.ts';
import { collectYouTube, connectYouTube } from './youtube.ts';
import { collectInstagram } from './instagram.ts';
import { collectThreads, connectThreads } from './threads.ts';
import { loadToken, saveSnapshot, saveToken } from './store.ts';

// 플랫폼을 추가할 때는 여기 한 줄과 수집기 파일 하나만 더한다.
const collectors: Partial<Record<Platform, Collector>> = {
  youtube: collectYouTube,
  instagram: collectInstagram,
  threads: collectThreads,
};

const db = createClient(
  Deno.env.get('SUPABASE_URL')!,
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default,
  { auth: { persistSession: false } },
);

// "지금 수집" 버튼을 누르는 대시보드 주소. 다른 사이트의 페이지는 브라우저가 이 함수를 부르지 못한다.
const DASHBOARD_ORIGIN = 'https://lancekim1004.github.io';
const CORS = {
  'Access-Control-Allow-Origin': DASHBOARD_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Vary': 'Origin',
};

function koreaToday(): string {
  return new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

// 쓰레드 연결 주소. 메타 앱 설정의 "유효한 OAuth 리디렉션 URI"에 이 값을 그대로 넣는다.
const THREADS_REDIRECT = `${Deno.env.get('SUPABASE_URL')}/functions/v1/collect/threads`;
// 유튜브 연결 주소. 구글 OAuth 클라이언트의 "승인된 리디렉션 URI"에 이 값을 그대로 넣는다.
const YOUTUBE_REDIRECT = `${Deno.env.get('SUPABASE_URL')}/functions/v1/collect/youtube`;

function envSecret(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`비밀 값 ${name} 이(가) 설정되지 않음`);
  return value;
}

function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && Object.hasOwn(collectors, value);
}

type RunResult = { status: 'success' | 'partial' | 'failed'; posts: number | null; error: string | null };

// 시간 제한으로 강제 종료된 실행은 끝 기록이 없다. 10분 넘게 running 이면 실패로 정리한다.
async function failStaleRuns() {
  await db.from('collection_runs')
    .update({ status: 'failed', finished_at: new Date().toISOString(), error: '시간 초과 (종료 기록 없음)' })
    .eq('status', 'running')
    .lt('started_at', new Date(Date.now() - 10 * 60_000).toISOString());
}

// 이미 만든 수집 기록(runId)에 대해 수집하고 저장한 뒤 결과를 그 기록에 남긴다.
async function runCollector(platform: Platform, kind: RunKind, runId: number): Promise<RunResult> {
  const usedSecrets: string[] = [];
  const secret = (name: string) => {
    const value = envSecret(name);
    usedSecrets.push(value);
    return value;
  };
  const redact = (text: string) => usedSecrets.reduce((t, s) => t.replaceAll(s, '***'), text);
  const today = koreaToday();
  const scope = SCOPE_OF[kind];
  const ctx = {
    today,
    scope,
    secret,
    loadToken: async () => {
      const token = await loadToken(db, platform);
      if (token) usedSecrets.push(token.accessToken);
      return token;
    },
    saveToken: async (token: StoredToken) => {
      usedSecrets.push(token.accessToken);
      await saveToken(db, platform, token);
    },
  };

  let result: RunResult;
  try {
    const snap = await collectors[platform]!(ctx);
    await saveSnapshot(db, platform, scope, today, snap);
    result = {
      status: snap.warnings.length ? 'partial' : 'success',
      posts: snap.posts.length,
      error: snap.warnings.length ? redact(snap.warnings.join('\n')) : null,
    };
  } catch (e) {
    result = { status: 'failed', posts: null, error: redact(e instanceof Error ? e.message : String(e)) };
  }

  const { error: finishError } = await db.from('collection_runs').update({
    status: result.status,
    finished_at: new Date().toISOString(),
    posts_collected: result.posts,
    error: result.error,
  }).eq('id', runId);
  if (finishError) console.error('수집 기록 마무리 실패', finishError.message);
  return result;
}

// 예약 실행: 데이터베이스(pg_cron)가 Vault 의 비밀 값을 x-collector-secret 헤더에 담아 부른다.
async function scheduled(req: Request, candidate: string): Promise<Response> {
  const { data: authorized, error: authError } = await db.rpc('collector_secret_ok', { candidate });
  if (authError) return json({ error: authError.message }, 500);
  if (authorized !== true) return json({ error: 'unauthorized' }, 401);

  const { platform, kind } = await req.json().catch(() => ({}));
  if (!isPlatform(platform)) return json({ error: `unknown platform: ${platform}` }, 400);
  if (kind !== 'daily' && kind !== 'hourly') return json({ error: `unknown kind: ${kind}` }, 400);

  await failStaleRuns();
  const { data: run, error: runError } = await db
    .from('collection_runs').insert({ platform, kind }).select('id').single();
  if (runError) return json({ error: runError.message }, 500);
  const result = await runCollector(platform, kind, run.id);
  return json(result, result.status === 'failed' ? 500 : 200);
}

// "지금 수집" 버튼: 대시보드에 로그인한 소유자만. 같은 플랫폼은 10분에 한 번까지(데이터베이스가 판단).
async function manual(req: Request): Promise<Response> {
  const reply = (body: unknown, status = 200) => json(body, status, CORS);
  const jwt = req.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (!jwt) return reply({ error: '로그인이 필요합니다' }, 401);
  const { data: auth, error: authError } = await db.auth.getUser(jwt);
  if (authError || !auth.user) return reply({ error: '로그인이 필요합니다' }, 401);
  const { data: owner, error: ownerError } = await db.rpc('is_app_owner', { uid: auth.user.id });
  if (ownerError) return reply({ error: ownerError.message }, 500);
  if (owner !== true) return reply({ error: '소유자만 수집할 수 있습니다' }, 403);

  const { platform } = await req.json().catch(() => ({}));
  if (!isPlatform(platform)) return reply({ error: `unknown platform: ${platform}` }, 400);

  await failStaleRuns();
  const { data: claim, error: claimError } = await db.rpc('claim_manual_run', { target: platform });
  if (claimError) return reply({ error: claimError.message }, 500);
  if (claim.run_id == null) return reply({ error: 'too_soon', retryAfter: claim.retry_after }, 429);
  const result = await runCollector(platform, 'manual', claim.run_id);
  return reply(result, result.status === 'failed' ? 500 : 200);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method === 'GET' && /\/threads\/?$/.test(url.pathname)) {
    const known = ['THREADS_APP_SECRET'].map((n) => Deno.env.get(n)).filter((v): v is string => Boolean(v));
    return connectThreads(url, {
      secret: envSecret,
      saveToken: (token) => saveToken(db, 'threads', token),
      redirectUri: THREADS_REDIRECT,
      redact: (text) => known.reduce((t, s) => t.replaceAll(s, '***'), text),
    });
  }
  if (req.method === 'GET' && /\/youtube\/?$/.test(url.pathname)) {
    const known = ['YOUTUBE_CLIENT_SECRET'].map((n) => Deno.env.get(n)).filter((v): v is string => Boolean(v));
    return connectYouTube(url, {
      secret: envSecret,
      saveToken: (token) => saveToken(db, 'youtube', token),
      redirectUri: YOUTUBE_REDIRECT,
      redact: (text) => known.reduce((t, s) => t.replaceAll(s, '***'), text),
    });
  }
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const candidate = req.headers.get('x-collector-secret');
  return candidate !== null ? scheduled(req, candidate) : manual(req);
});
