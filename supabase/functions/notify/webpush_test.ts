import { assertEquals, assertMatch } from 'jsr:@std/assert@1';
import { b64u, encryptPayload, generateVapidKeys, unb64u, vapidAuthorization } from './webpush.ts';

// RFC 8291 부록 A 의 값(rfc-editor.org/rfc/rfc8291#appendix-A).
const RFC = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

Deno.test('본문 암호화가 RFC 8291 부록 A 결과와 똑같다', async () => {
  const body = await encryptPayload(
    { endpoint: 'https://push.example/x', p256dh: RFC.uaPublic, auth: RFC.auth },
    unb64u(RFC.plaintext),
    { senderPrivate: unb64u(RFC.asPrivate), senderPublic: unb64u(RFC.asPublic), salt: unb64u(RFC.salt) },
  );
  assertEquals(b64u(body), RFC.body);
});

Deno.test('VAPID 서명은 푸시 주소의 출처를 aud 로 담고, 공개 키로 검증된다', async () => {
  const keys = await generateVapidKeys();
  assertEquals(unb64u(keys.publicKey).length, 65);
  const now = Date.parse('2026-12-13T00:00:00Z');
  const header = await vapidAuthorization('https://web.push.apple.com/abc/def', keys, 'https://example.com/about', now);
  const m = header.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/);
  assertMatch(header, /^vapid t=/);
  const [, h, c, s, k] = m!;
  assertEquals(k, keys.publicKey);
  const claims = JSON.parse(new TextDecoder().decode(unb64u(c)));
  assertEquals(claims.aud, 'https://web.push.apple.com');
  assertEquals(claims.exp, now / 1000 + 12 * 3600);
  assertEquals(claims.sub, 'https://example.com/about');
  const pub = await crypto.subtle.importKey('raw', unb64u(k), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, unb64u(s), new TextEncoder().encode(`${h}.${c}`));
  assertEquals(ok, true);
});
