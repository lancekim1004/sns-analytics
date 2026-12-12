// 웹 푸시 보내기. 외부 라이브러리 없이 표준 암호(WebCrypto)만 쓴다.
//   본문 암호화 RFC 8291 (aes128gcm, RFC 8188) - rfc-editor.org/rfc/rfc8291
//   보내는 서버 확인 RFC 8292 (VAPID, ES256 JWT, exp 24시간 이내) - rfc-editor.org/rfc/rfc8292
//   아이폰은 받은 푸시마다 알림을 보여야 하고, 어기면 구독이 취소된다 - webkit.org/blog/12945/meet-web-push/

export interface Subscription {
  endpoint: string;
  p256dh: string; // 받는 쪽 공개 키(base64url, 65바이트)
  auth: string; // 받는 쪽 인증 비밀(base64url, 16바이트)
}

export interface VapidKeys {
  publicKey: string; // base64url, 비압축 65바이트. 브라우저 구독(applicationServerKey)에 쓴다.
  privateJwk: JsonWebKey;
}

export interface PushMessage {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

const enc = new TextEncoder();
// WebCrypto 가 받는 바이트 형(공유 메모리가 아닌 ArrayBuffer).
type Bytes = Uint8Array<ArrayBuffer>;

export function b64u(bytes: Bytes): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(text: string): Bytes {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

// 비압축 공개 키(0x04 || x || y)와 JWK 사이 변환.
function rawToJwk(raw: Bytes, d?: Bytes): JsonWebKey {
  return {
    kty: 'EC',
    crv: 'P-256',
    x: b64u(raw.slice(1, 33)),
    y: b64u(raw.slice(33, 65)),
    ...(d ? { d: b64u(d) } : {}),
    ext: true,
  };
}

function jwkToRaw(jwk: JsonWebKey): Bytes {
  return concat(new Uint8Array([4]), unb64u(jwk.x!), unb64u(jwk.y!));
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey: b64u(jwkToRaw(privateJwk)), privateJwk };
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

// 시험에서 RFC 8291 부록 A 값으로 확인할 수 있게 보내는 쪽 키와 salt 를 바꿔 넣을 수 있다.
export interface EncryptOptions {
  senderPrivate?: Bytes;
  senderPublic?: Bytes;
  salt?: Bytes;
}

export async function encryptPayload(sub: Subscription, plaintext: Bytes, opts: EncryptOptions = {}): Promise<Bytes> {
  const uaPublic = unb64u(sub.p256dh);
  const authSecret = unb64u(sub.auth);
  let senderPrivateKey: CryptoKey;
  let asPublic: Bytes;
  if (opts.senderPrivate && opts.senderPublic) {
    asPublic = opts.senderPublic;
    senderPrivateKey = await crypto.subtle.importKey(
      'jwk', rawToJwk(asPublic, opts.senderPrivate), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'],
    );
  } else {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    senderPrivateKey = pair.privateKey;
    asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  }
  const receiverKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: receiverKey }, senderPrivateKey, 256));

  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  // 레코드 하나: 본문 뒤에 마지막 레코드 표시(0x02).
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))));

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  return concat(header, asPublic, ciphertext);
}

export async function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): Promise<string> {
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  })));
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  // WebCrypto 의 ECDSA 서명은 r||s 64바이트라 JWS(ES256) 형식 그대로다.
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${keys.publicKey}`;
}

export type SendResult = 'ok' | 'gone' | { error: string };

// gone: 구독이 사라졌다(404, 410). 보내는 쪽은 그 구독을 지운다.
export async function sendPush(
  sub: Subscription,
  message: PushMessage,
  keys: VapidKeys,
  subject: string,
  urgency: 'high' | 'normal',
): Promise<SendResult> {
  const body = await encryptPayload(sub, enc.encode(JSON.stringify(message)));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuthorization(sub.endpoint, keys, subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(24 * 3600),
      Urgency: urgency,
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (res.ok) return 'ok';
  if (res.status === 404 || res.status === 410) return 'gone';
  const text = (await res.text().catch(() => '')).slice(0, 200);
  return { error: `push ${res.status} ${text}` };
}
