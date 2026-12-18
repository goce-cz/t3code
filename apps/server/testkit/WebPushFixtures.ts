// oxlint-disable-next-line effecttsgo/node-builtin-import -- a real HTTP receiver and the browser side of RFC 8291 for tests.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a real HTTP receiver stands in for the push service.
import * as NodeHttp from "node:http";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import { base64UrlEncode } from "../src/webPush/webPushCrypto.ts";

/** A browser's side of a subscription: the keys it hands out and the private key to read pushes. */
export function makeBrowserKeys() {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = new Uint8Array(NodeCrypto.randomBytes(16));
  return {
    keys: {
      p256dh: base64UrlEncode(new Uint8Array(ecdh.getPublicKey())),
      auth: base64UrlEncode(auth),
    },
    decrypt: (body: Uint8Array) => decryptWebPush(body, ecdh, auth),
  };
}

function decryptWebPush(body: Uint8Array, receiver: NodeCrypto.ECDH, auth: Uint8Array): string {
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const senderPublicKey = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const shared = receiver.computeSecret(senderPublicKey);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    receiver.getPublicKey(),
    senderPublicKey,
  ]);
  const ikm = new Uint8Array(NodeCrypto.hkdfSync("sha256", shared, auth, keyInfo, 32));
  const key = NodeCrypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = NodeCrypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12);
  const decipher = NodeCrypto.createDecipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  // The last byte is the 0x02 last-record delimiter.
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

export interface ReceivedPush {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: Uint8Array;
}

/** A local push service: answers each path with its status (201 by default) and records pushes. */
export const makeFakePushService = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly server: NodeHttp.Server;
        readonly origin: string;
        readonly statusByPath: Map<string, number>;
        readonly received: Array<ReceivedPush>;
        readonly next: Effect.Effect<ReceivedPush>;
      }>((resolve) => {
        const statusByPath = new Map<string, number>();
        const received: Array<ReceivedPush> = [];
        const waiters: Array<(push: ReceivedPush) => void> = [];
        let taken = 0;
        const server = NodeHttp.createServer((request, response) => {
          const chunks: Array<Buffer> = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const push = {
              path: request.url ?? "",
              headers: request.headers,
              body: new Uint8Array(Buffer.concat(chunks)),
            };
            received.push(push);
            response.statusCode = statusByPath.get(push.path) ?? 201;
            response.end();
            const waiter = waiters.shift();
            if (waiter) {
              taken += 1;
              waiter(push);
            }
          });
        });
        const next = Effect.promise(
          () =>
            new Promise<ReceivedPush>((resolveNext) => {
              const ready = received[taken];
              if (ready) {
                taken += 1;
                resolveNext(ready);
              } else waiters.push(resolveNext);
            }),
        );
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          resolve({ server, origin: `http://127.0.0.1:${port}`, statusByPath, received, next });
        });
      }),
  ),
  ({ server }) => Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
);

/** The real secret store in a throwaway state directory. */
export const layerTestSecrets = ServerSecretStore.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-web-push-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer)),
);
