import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import type { Collector, Platform, StoredToken } from './types.ts';
import { collectYouTube } from './youtube.ts';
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

function koreaToday(): string {
  return new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// 쓰레드 연결 주소. 메타 앱 설정의 "유효한 OAuth 리디렉션 URI"에 이 값을 그대로 넣는다.
const THREADS_REDIRECT = `${Deno.env.get('SUPABASE_URL')}/functions/v1/collect/threads`;

function envSecret(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`비밀 값 ${name} 이(가) 설정되지 않음`);
  return value;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === 'GET' && /\/threads\/?$/.test(url.pathname)) {
    const known = ['THREADS_APP_SECRET'].map((n) => Deno.env.get(n)).filter((v): v is string => Boolean(v));
    return connectThreads(url, {
      secret: envSecret,
      saveToken: (token) => saveToken(db, 'threads', token),
      redirectUri: THREADS_REDIRECT,
      redact: (text) => known.reduce((t, s) => t.replaceAll(s, '***'), text),
    });
  }
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const { data: authorized, error: authError } = await db.rpc('collector_secret_ok', {
    candidate: req.headers.get('x-collector-secret') ?? '',
  });
  if (authError) return json({ error: authError.message }, 500);
  if (authorized !== true) return json({ error: 'unauthorized' }, 401);

  const { platform } = await req.json().catch(() => ({}));
  const collect = collectors[platform as Platform];
  if (!collect) return json({ error: `unknown platform: ${platform}` }, 400);

  // 시간 제한으로 강제 종료된 실행은 끝 기록이 없다. 10분 넘게 running 이면 실패로 정리한다.
  await db.from('collection_runs')
    .update({ status: 'failed', finished_at: new Date().toISOString(), error: '시간 초과 (종료 기록 없음)' })
    .eq('status', 'running')
    .lt('started_at', new Date(Date.now() - 10 * 60_000).toISOString());

  const { data: run, error: runError } = await db
    .from('collection_runs').insert({ platform }).select('id').single();
  if (runError) return json({ error: runError.message }, 500);

  const usedSecrets: string[] = [];
  const secret = (name: string) => {
    const value = envSecret(name);
    usedSecrets.push(value);
    return value;
  };
  const redact = (text: string) => usedSecrets.reduce((t, s) => t.replaceAll(s, '***'), text);
  const today = koreaToday();
  const ctx = {
    today,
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

  let result: { status: 'success' | 'partial' | 'failed'; posts: number | null; error: string | null };
  try {
    const snap = await collect(ctx);
    await saveSnapshot(db, platform, today, snap);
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
  }).eq('id', run.id);
  if (finishError) console.error('수집 기록 마무리 실패', finishError.message);

  return json(result, result.status === 'failed' ? 500 : 200);
});
