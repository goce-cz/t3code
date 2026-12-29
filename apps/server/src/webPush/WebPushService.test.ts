// oxlint-disable-next-line effecttsgo/node-builtin-import -- verifies the VAPID signature with the public key alone.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  layerTestSecrets,
  makeBrowserKeys,
  makeFakePushService,
} from "../../testkit/WebPushFixtures.ts";
import * as WebPushService from "./WebPushService.ts";
import {
  base64UrlDecode,
  base64UrlEncode,
  encryptWebPushPayload,
  vapidAuthorization,
  vapidKeysFromPrivateScalar,
} from "./webPushCrypto.ts";

describe("webPushCrypto", () => {
  it("encrypts the RFC 8291 example message to the RFC's bytes", () => {
    const body = encryptWebPushPayload({
      payload: new TextEncoder().encode("When I grow up, I want to be a watermelon"),
      receiverPublicKey: base64UrlDecode(
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      ),
      authSecret: base64UrlDecode("BTBZMqHH6r4Tts7J_aSIgg"),
      salt: base64UrlDecode("DGv6ra1nlYgDCS1FRnbzlw"),
      senderPrivateKey: base64UrlDecode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    });
    assert.strictEqual(
      base64UrlEncode(body),
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("signs a VAPID token for the endpoint's origin that the public key verifies", () => {
    const keys = vapidKeysFromPrivateScalar(new Uint8Array(NodeCrypto.randomBytes(32)));
    const header = vapidAuthorization({
      keys,
      endpoint: new URL("https://push.example.com/send/abc?x=1"),
      subject: "https://example.com",
      expiresAt: 1_800_000_000,
    });
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    assert(match !== null);
    const [, jwtHeader, claims, signature, publicKey] = match;
    assert.strictEqual(publicKey, base64UrlEncode(keys.publicKey));
    assert.deepStrictEqual(JSON.parse(Buffer.from(jwtHeader!, "base64url").toString()), {
      typ: "JWT",
      alg: "ES256",
    });
    assert.deepStrictEqual(JSON.parse(Buffer.from(claims!, "base64url").toString()), {
      aud: "https://push.example.com",
      exp: 1_800_000_000,
      sub: "https://example.com",
    });
    const verifier = NodeCrypto.createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: base64UrlEncode(keys.publicKey.subarray(1, 33)),
        y: base64UrlEncode(keys.publicKey.subarray(33)),
      },
    });
    assert.isTrue(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${jwtHeader}.${claims}`),
        { key: verifier, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    );
  });
});

const notification = {
  title: "Thread",
  body: "Approval needed · Project",
  url: "/env/thread",
  tag: "0123456789abcdef",
  urgent: true,
};

describe("WebPushService", () => {
  it.live("delivers to subscriptions, removes gone ones and refuses private addresses", () =>
    Effect.gen(function* () {
      const service = yield* makeFakePushService;
      const push = yield* WebPushService.makeWith({
        filename: ":memory:",
        allowedHosts: ["127.0.0.1"],
      });
      const session = AuthSessionId.make("session-a");
      const phone = makeBrowserKeys();
      const laptop = makeBrowserKeys();
      const phoneEndpoint = `${service.origin}/push/phone`;
      const laptopEndpoint = `${service.origin}/push/laptop`;
      yield* push.subscribe(session, { endpoint: phoneEndpoint, keys: phone.keys });
      yield* push.subscribe(AuthSessionId.make("session-b"), {
        endpoint: laptopEndpoint,
        keys: laptop.keys,
      });

      service.statusByPath.set("/push/laptop", 410);
      yield* push.notify(notification);
      assert.strictEqual(service.received.length, 2);
      const delivered = service.received.find((push) => push.path === "/push/phone");
      assert(delivered !== undefined);
      assert.strictEqual(delivered.headers["content-encoding"], "aes128gcm");
      assert.strictEqual(delivered.headers.urgency, "high");
      assert.strictEqual(delivered.headers.topic, notification.tag);
      assert.match(String(delivered.headers.authorization), /^vapid t=.+, k=.+$/);
      const { urgent: _urgent, ...payload } = notification;
      assert.deepStrictEqual(JSON.parse(phone.decrypt(delivered.body)), payload);

      // The laptop's push service answered 410, so it is gone; a test to it now fails.
      const gone = yield* push.sendTest(laptopEndpoint).pipe(Effect.flip);
      assert.include(gone.message, "not subscribed");
      yield* push.sendTest(phoneEndpoint);
      assert.strictEqual(service.received.length, 3);

      yield* push.unsubscribe(phoneEndpoint);
      assert.isFalse(yield* push.hasSubscriptions);

      yield* push.subscribe(session, { endpoint: phoneEndpoint, keys: phone.keys });
      yield* push.removeSession(session);
      assert.isFalse(yield* push.hasSubscriptions);

      const refused = yield* Effect.forEach(
        [
          "https://10.1.2.3/push",
          "https://[::1]/push",
          "http://push.example.com/push",
          "not a url",
        ],
        (endpoint) => push.subscribe(session, { endpoint, keys: phone.keys }).pipe(Effect.flip),
      );
      assert.deepStrictEqual(
        refused.map((error) => error._tag),
        ["WebPushError", "WebPushError", "WebPushError", "WebPushError"],
      );
      assert.isFalse(yield* push.hasSubscriptions);
    }).pipe(Effect.provide(layerTestSecrets), Effect.scoped),
  );
});
