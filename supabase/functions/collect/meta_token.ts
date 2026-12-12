// 메타(인스타그램·쓰레드) 장기 토큰의 공통 규칙: 만료 전 자동 갱신과 저장 재시도.
import type { CollectorContext, StoredToken } from './types.ts';

const DAY_MS = 86_400_000;
// 만료까지 이보다 적게 남았고, 마지막 갱신에서 이만큼 지났으면 갱신한다.
const REFRESH_WHEN_LEFT_MS = 50 * DAY_MS;
const REFRESH_MIN_AGE_MS = 25 * 3_600_000;
const SAVE_FAILED = '갱신한 토큰을 저장하지 못함';

export interface TokenInfo {
  scopes: string[];
  // 만료 기한이 없으면 'infinity'.
  expiresAt: string;
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function saveWithRetry(ctx: CollectorContext, token: StoredToken) {
  try {
    await ctx.saveToken(token);
  } catch {
    try {
      await ctx.saveToken(token);
    } catch (e) {
      throw new Error(`${SAVE_FAILED} (다음 실행 때 다시 시도): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// 저장된 토큰을 검사하고, 만료가 다가오면 renew 로 새 토큰을 받아 저장한다.
// 갱신이 실패하면 기존 토큰으로 수집을 계속하고 경고만 남긴다.
export async function keepFresh<I extends TokenInfo>(
  ctx: CollectorContext,
  stored: StoredToken,
  inspect: (token: string) => Promise<I>,
  renew: (token: string) => Promise<string>,
  warnings: string[],
): Promise<{ token: string; info: I }> {
  const now = new Date();
  const info = await inspect(stored.accessToken);
  const due = info.expiresAt !== 'infinity'
    && Date.parse(info.expiresAt) - now.getTime() < REFRESH_WHEN_LEFT_MS
    && now.getTime() - Date.parse(stored.refreshedAt) >= REFRESH_MIN_AGE_MS;
  if (!due) {
    if (info.expiresAt !== stored.expiresAt || info.scopes.join() !== stored.scopes.join()) {
      await saveWithRetry(ctx, { ...stored, scopes: info.scopes, expiresAt: info.expiresAt });
    }
    return { token: stored.accessToken, info };
  }
  try {
    const fresh = await renew(stored.accessToken);
    const freshInfo = await inspect(fresh);
    await saveWithRetry(ctx, {
      ...stored, accessToken: fresh, scopes: freshInfo.scopes, expiresAt: freshInfo.expiresAt, refreshedAt: now.toISOString(),
    });
    return { token: fresh, info: freshInfo };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(SAVE_FAILED)) throw e;
    warnings.push(`토큰 자동 갱신 실패, 기존 토큰으로 수집함: ${e instanceof Error ? e.message : String(e)}`);
    await saveWithRetry(ctx, { ...stored, scopes: info.scopes, expiresAt: info.expiresAt, refreshedAt: now.toISOString() });
    return { token: stored.accessToken, info };
  }
}
