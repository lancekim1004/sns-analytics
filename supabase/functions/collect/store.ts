import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { Platform, PostSnapshot, ReachSplit, Scope, Snapshot, StoredToken } from './types.ts';
import { SCOPE_DAYS } from './types.ts';

function check<T>(result: { data: T; error: { message: string } | null }, what: string): T {
  if (result.error) throw new Error(`${what} 저장 실패: ${result.error.message}`);
  return result.data;
}

// 받은 값만 칸에 넣는다. 받지 못했으면(null) 칸을 건드리지 않는다.
function reachColumns(r: ReachSplit | null | undefined) {
  if (!r) return {};
  return {
    ...(r.followers != null ? { reach_followers: r.followers } : {}),
    ...(r.nonFollowers != null ? { reach_non_followers: r.nonFollowers } : {}),
  };
}

// 수집 범위 안에 있어야 할 글이 이번에 보이지 않으면 사라진(삭제·비공개) 때를 적는다.
// 경고가 있는 수집은 목록이 덜 왔을 수 있어서 건너뛴다. 범위 끝에 걸린 글은 1시간 여유를 두고 뺀다.
// 다시 보인 글은 아래 posts 저장에서 gone_at 을 비운다.
async function markGone(db: SupabaseClient, platform: Platform, scope: Scope, collectedAt: string, snap: Snapshot) {
  if (snap.warnings.length) return;
  const since = new Date(Date.parse(collectedAt) - SCOPE_DAYS[scope] * 86_400_000 + 3_600_000).toISOString();
  let query = db.from('posts').update({ gone_at: collectedAt })
    .eq('platform', platform).is('gone_at', null).gte('published_at', since);
  const seen = snap.posts.map((p) => `"${p.externalId.replaceAll('"', '')}"`);
  if (seen.length) query = query.not('external_id', 'in', `(${seen.join(',')})`);
  check(await query, 'posts 사라짐 표시');
}

// 하루 기록(account_daily, post_daily)은 매일 아침 전체 수집(full)에서만 쓴다.
//   같은 날 다시 실행하면 그날 줄을 최신 값으로 덮어쓴다(날짜+대상이 고유 키).
// 시간 기록(account_hourly, post_hourly)은 모든 실행에서 수집 시각으로 한 줄씩 더한다.
//   게시글은 올린 지 7일 안의 것만 남긴다. 30일 지난 시간 기록은 데이터베이스가 매일 지운다.
export async function saveSnapshot(
  db: SupabaseClient,
  platform: Platform,
  scope: Scope,
  date: string,
  snap: Snapshot,
): Promise<void> {
  const collectedAt = new Date().toISOString();
  if (scope === 'full') {
    check(
      await db.from('account_daily').upsert({
        platform,
        snapshot_date: date,
        followers: snap.account.followers,
        total_views: snap.account.totalViews,
        views_day: snap.account.viewsDay,
        ...reachColumns(snap.account.reach),
        collected_at: collectedAt,
      }, { onConflict: 'platform,snapshot_date' }),
      'account_daily',
    );
    for (const c of snap.viewsDayCorrections ?? []) {
      const fix = { ...(c.viewsDay != null ? { views_day: c.viewsDay } : {}), ...reachColumns(c.reach) };
      if (!Object.keys(fix).length) continue;
      check(
        await db.from('account_daily').update(fix)
          .eq('platform', platform).eq('snapshot_date', c.date),
        'account_daily 보정',
      );
    }
  }
  check(
    await db.from('account_hourly').insert({
      platform,
      captured_at: collectedAt,
      followers: snap.account.followers,
      total_views: snap.account.totalViews,
    }),
    'account_hourly',
  );
  await markGone(db, platform, scope, collectedAt, snap);
  if (snap.posts.length === 0) return;

  const saved = check(
    await db.from('posts').upsert(
      snap.posts.map((p) => ({
        platform,
        external_id: p.externalId,
        title: p.title?.slice(0, 200) ?? null,
        url: p.url,
        published_at: p.publishedAt,
        format: p.format,
        gone_at: null,
      })),
      { onConflict: 'platform,external_id' },
    ).select('id, external_id'),
    'posts',
  );
  const idOf = new Map((saved ?? []).map((row: { id: number; external_id: string }) => [row.external_id, row.id]));
  const values = (p: PostSnapshot) => ({
    views: p.views, likes: p.likes, comments: p.comments, shares: p.shares,
    saves: p.saves ?? null, reach: p.reach ?? null, avg_watch_ms: p.avgWatchMs ?? null,
    follows: p.follows ?? null, profile_visits: p.profileVisits ?? null,
    skip_rate: p.skipRate ?? null, avg_view_pct: p.avgViewPct ?? null,
  });

  if (scope === 'full') {
    check(
      await db.from('post_daily').upsert(
        snap.posts.map((p) => ({ post_id: idOf.get(p.externalId), snapshot_date: date, ...values(p), collected_at: collectedAt })),
        { onConflict: 'post_id,snapshot_date' },
      ),
      'post_daily',
    );
    const traffic = snap.posts.flatMap((p) => (p.traffic ?? []).map((t) => ({
      post_id: idOf.get(p.externalId), snapshot_date: date, source: t.source, views: t.views, collected_at: collectedAt,
    })));
    if (traffic.length) {
      check(await db.from('post_traffic_daily').upsert(traffic, { onConflict: 'post_id,snapshot_date,source' }), 'post_traffic_daily');
    }
  }
  const hourlySince = Date.parse(collectedAt) - SCOPE_DAYS.recent * 86_400_000;
  const young = snap.posts.filter((p) => Date.parse(p.publishedAt) >= hourlySince);
  if (young.length === 0) return;
  check(
    await db.from('post_hourly').insert(
      young.map((p) => ({ post_id: idOf.get(p.externalId), captured_at: collectedAt, ...values(p) })),
    ),
    'post_hourly',
  );
}

// ---------- 토큰 (Vault) ----------
export async function loadToken(db: SupabaseClient, platform: Platform): Promise<StoredToken | null> {
  const value = check(await db.rpc('token_get', { target: platform }), '토큰 읽기') as string | null;
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    // 파싱 오류 메시지에는 값 앞부분이 들어가므로 그대로 내보내지 않는다.
    throw new Error(`Vault 의 token_${platform} 값이 수집기가 저장한 형식이 아님 (직접 넣은 토큰이면 지우고 다시 연결해 주세요)`);
  }
}

// 토큰 값은 Vault 에, 만료 시각 등 값이 아닌 정보는 대시보드가 읽는 token_status 에 둔다.
export async function saveToken(db: SupabaseClient, platform: Platform, token: StoredToken): Promise<void> {
  check(await db.rpc('token_put', { target: platform, value: JSON.stringify(token) }), '토큰');
  check(
    await db.from('token_status').upsert({
      platform,
      account_name: token.username,
      scopes: token.scopes,
      expires_at: token.expiresAt,
      refreshed_at: token.refreshedAt,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'platform' }),
    'token_status',
  );
}
