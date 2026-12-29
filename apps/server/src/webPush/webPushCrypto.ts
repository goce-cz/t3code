// oxlint-disable-next-line effecttsgo/node-builtin-import -- RFC 8291 needs raw ECDH, HKDF and AES-GCM, which effect/crypto does not offer.
import * as NodeCrypto from "node:crypto";

// RFC 8291 (message encryption, aes128gcm from RFC 8188) and RFC 8292 (VAPID) on node:crypto.

export const base64UrlEncode = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64url");

export const base64UrlDecode = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "base64url"));

const RECORD_SIZE = 4096;
const PUBLIC_KEY_LENGTH = 65;
const AUTH_SECRET_LENGTH = 16;
const SALT_LENGTH = 16;

const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) =>
  new Uint8Array(NodeCrypto.hkdfSync("sha256", ikm, salt, info, length));

const concat = (...parts: ReadonlyArray<Uint8Array>) => new Uint8Array(Buffer.concat(parts));
const ascii = (text: string) => new TextEncoder().encode(text);

/**
 * Encrypts one push message for a subscription. `salt` and `senderPrivateKey` are for the RFC's
 * test vector only; every real message takes fresh ones.
 */
export function encryptWebPushPayload(input: {
  readonly payload: Uint8Array;
  /** The subscription's `p256dh`, an uncompressed P-256 point. */
  readonly receiverPublicKey: Uint8Array;
  /** The subscription's `auth`. */
  readonly authSecret: Uint8Array;
  readonly salt?: Uint8Array;
  readonly senderPrivateKey?: Uint8Array;
}): Uint8Array {
  if (input.receiverPublicKey.length !== PUBLIC_KEY_LENGTH || input.receiverPublicKey[0] !== 4) {
    throw new Error("The subscription key is not an uncompressed P-256 public key.");
  }
  if (input.authSecret.length !== AUTH_SECRET_LENGTH) {
    throw new Error("The subscription's authentication secret is not 16 bytes.");
  }
  // One record: the payload, the 0x02 last-record delimiter and the 16-byte tag must fit.
  if (input.payload.length + 1 + 16 > RECORD_SIZE) {
    throw new Error("The push payload is too large.");
  }
  const sender = NodeCrypto.createECDH("prime256v1");
  if (input.senderPrivateKey) sender.setPrivateKey(input.senderPrivateKey);
  else sender.generateKeys();
  const senderPublicKey = new Uint8Array(sender.getPublicKey());
  const sharedSecret = new Uint8Array(sender.computeSecret(input.receiverPublicKey));
  const salt = input.salt ?? new Uint8Array(NodeCrypto.randomBytes(SALT_LENGTH));

  const keyInfo = concat(ascii("WebPush: info\0"), input.receiverPublicKey, senderPublicKey);
  const ikm = hkdf(input.authSecret, sharedSecret, keyInfo, 32);
  const contentKey = hkdf(salt, ikm, ascii("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, ascii("Content-Encoding: nonce\0"), 12);

  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", contentKey, nonce);
  const ciphertext = concat(
    cipher.update(concat(input.payload, new Uint8Array([2]))),
    cipher.final(),
    cipher.getAuthTag(),
  );
  const header = new Uint8Array(SALT_LENGTH + 4 + 1 + PUBLIC_KEY_LENGTH);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(SALT_LENGTH, RECORD_SIZE);
  header[SALT_LENGTH + 4] = PUBLIC_KEY_LENGTH;
  header.set(senderPublicKey, SALT_LENGTH + 5);
  return concat(header, ciphertext);
}

export interface VapidKeys {
  /** Uncompressed P-256 point, the `applicationServerKey` browsers subscribe with. */
  readonly publicKey: Uint8Array;
  readonly privateKey: NodeCrypto.KeyObject;
}

/** The key pair from its stored 32-byte private scalar. Throws when it is not a valid scalar. */
export function vapidKeysFromPrivateScalar(scalar: Uint8Array): VapidKeys {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.setPrivateKey(scalar);
  const publicKey = new Uint8Array(ecdh.getPublicKey());
  const privateKey = NodeCrypto.createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: base64UrlEncode(scalar),
      x: base64UrlEncode(publicKey.subarray(1, 33)),
      y: base64UrlEncode(publicKey.subarray(33, 65)),
    },
  });
  return { publicKey, privateKey };
}

/** The `Authorization` header value for a push to `endpoint` (RFC 8292). */
export function vapidAuthorization(input: {
  readonly keys: VapidKeys;
  readonly endpoint: URL;
  readonly subject: string;
  /** Seconds since the epoch; push services refuse more than 24 hours ahead. */
  readonly expiresAt: number;
}): string {
  const header = base64UrlEncode(ascii(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(
    ascii(JSON.stringify({ aud: input.endpoint.origin, exp: input.expiresAt, sub: input.subject })),
  );
  const signingInput = `${header}.${claims}`;
  const signature = NodeCrypto.sign("sha256", ascii(signingInput), {
    key: input.keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${base64UrlEncode(signature)}, k=${base64UrlEncode(input.keys.publicKey)}`;
}
