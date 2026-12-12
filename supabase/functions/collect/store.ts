import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { Platform, Snapshot, StoredToken } from './types.ts';

function check<T>(result: { data: T; error: { message: string } | null }, what: string): T {
  if (result.error) throw new Error(`${what} 저장 실패: ${result.error.message}`);
  return result.data;
}

// 같은 날 다시 실행하면 그날 줄을 최신 값으로 덮어쓴다(날짜+대상이 고유 키).
export async function saveSnapshot(
  db: SupabaseClient,
  platform: Platform,
  date: string,
  snap: Snapshot,
): Promise<void> {
  const collectedAt = new Date().toISOString();
  check(
    await db.from('account_daily').upsert({
      platform,
      snapshot_date: date,
      followers: snap.account.followers,
      total_views: snap.account.totalViews,
      views_day: snap.account.viewsDay,
      collected_at: collectedAt,
    }, { onConflict: 'platform,snapshot_date' }),
    'account_daily',
  );
  for (const c of snap.viewsDayCorrections ?? []) {
    check(
      await db.from('account_daily').update({ views_day: c.viewsDay })
        .eq('platform', platform).eq('snapshot_date', c.date),
      'account_daily 보정',
    );
  }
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
      })),
      { onConflict: 'platform,external_id' },
    ).select('id, external_id'),
    'posts',
  );
  const idOf = new Map((saved ?? []).map((row: { id: number; external_id: string }) => [row.external_id, row.id]));

  check(
    await db.from('post_daily').upsert(
      snap.posts.map((p) => ({
        post_id: idOf.get(p.externalId),
        snapshot_date: date,
        views: p.views,
        likes: p.likes,
        comments: p.comments,
        shares: p.shares,
        collected_at: collectedAt,
      })),
      { onConflict: 'post_id,snapshot_date' },
    ),
    'post_daily',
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
