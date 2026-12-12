// 브라우저로 여는 연결 주소(쓰레드, 유튜브)가 같이 쓰는 조각.
import type { StoredToken } from './types.ts';
import { hmacHex } from './meta_token.ts';

const STATE_TTL_MS = 15 * 60_000;

export interface ConnectDeps {
  secret: (name: string) => string;
  saveToken: (token: StoredToken) => Promise<void>;
  // 플랫폼 앱 설정에 등록한 연결 주소. 권한 창과 코드 교환에 똑같이 보내야 한다.
  redirectUri: string;
  redact: (text: string) => string;
}

// 권한 창으로 보낼 때 앱 시크릿으로 서명한 state 를 붙이고, 돌아오면 서명과 15분 기한을 확인한다.
// 남이 만든 코드를 내 연결 주소에 끼워 넣는 것을 막는다.
export async function signState(key: string, label: string, issuedAt: number): Promise<string> {
  return `${issuedAt}.${await hmacHex(key, `${label}-connect.${issuedAt}`)}`;
}

export async function stateOk(key: string, label: string, state: string | null, now: number): Promise<boolean> {
  const issuedAt = Number(state?.split('.')[0]);
  if (!Number.isFinite(issuedAt) || now - issuedAt > STATE_TTL_MS || issuedAt > now) return false;
  return state === await signState(key, label, issuedAt);
}

export function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
