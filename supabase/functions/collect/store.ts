import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { Platform, Snapshot } from './types.ts';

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
