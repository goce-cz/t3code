import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  WebPushError,
  WebPushNotificationPayload,
  type WebPushSubscription,
} from "@t3tools/contracts/webPush";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import {
  base64UrlDecode,
  base64UrlEncode,
  encryptWebPushPayload,
  vapidAuthorization,
  vapidKeysFromPrivateScalar,
} from "./webPushCrypto.ts";

/**
 * Hosts a push may go to although they are private or plain `http:`, for a local test receiver.
 * Comma-separated; unset allows only `https:` on public addresses.
 */
const ALLOWED_HOSTS_ENV = "T3CODE_WEB_PUSH_ALLOWED_HOSTS";
const VAPID_SECRET = "web-push-vapid-key";
// Push services want a contact; Apple refuses a JWT without a `mailto:` or `https:` subject.
const VAPID_SUBJECT = "https://github.com/goce-cz/t3code";
const MAX_SUBSCRIPTIONS = 50;
// An alert older than this is not worth showing when a phone comes back online.
const PUSH_TTL_SECONDS = 6 * 60 * 60;

export interface WebPushNotification extends WebPushNotificationPayload {
  /** Waits for the user go out at once; results may wait for a phone's next wake. */
  readonly urgent: boolean;
}

export class WebPushService extends Context.Service<
  WebPushService,
  {
    /** The VAPID public key, base64url; made once per environment. */
    readonly publicKey: Effect.Effect<string, WebPushError>;
    /** Stores the device's subscription, owned by the session that sent it. */
    readonly subscribe: (
      sessionId: AuthSessionId,
      subscription: WebPushSubscription,
    ) => Effect.Effect<void, WebPushError>;
    readonly unsubscribe: (endpoint: string) => Effect.Effect<void, WebPushError>;
    readonly sendTest: (endpoint: string) => Effect.Effect<void, WebPushError>;
    /** Sends to every subscription; ones the push service says are gone are removed. */
    readonly notify: (notification: WebPushNotification) => Effect.Effect<void>;
    readonly hasSubscriptions: Effect.Effect<boolean>;
    readonly removeSession: (sessionId: AuthSessionId) => Effect.Effect<void>;
  }
>()("t3/webPush/WebPushService") {}

interface SubscriptionRow {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

const openDatabase = Effect.fn("WebPushService.openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(
    NodeSqliteClient.layer({
      filename,
      spanAttributes: { "db.name": "web-push.sqlite", "service.name": "t3code-server" },
    }),
  );
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`CREATE TABLE IF NOT EXISTS web_push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`;
  return sql;
});

const failure = (message: string) => new WebPushError({ message });
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(WebPushNotificationPayload));

/** @public */
export const makeWith = Effect.fn("WebPushService.make")(function* (options: {
  readonly filename: string;
  readonly allowedHosts: ReadonlyArray<string>;
}) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  // A damaged file disables web push, not the server.
  const opened = yield* openDatabase(options.filename).pipe(
    Effect.tapError((error) => Effect.logError("Web push is unavailable", error)),
    Effect.mapError(() => failure("Could not open the web push database.")),
    Effect.result,
  );
  const database = Effect.fromResult(opened);
  // Pinned to the address it checked, so DNS rebinding cannot reach a private address.
  const transport = McpWebhookTransport.make(options.allowedHosts);
  const client = Context.get(yield* Layer.build(transport.layerClient), HttpClient.HttpClient);

  const keys = yield* secrets.getOrCreateRandom(VAPID_SECRET, 32).pipe(
    Effect.flatMap((scalar) =>
      Effect.try({
        try: () => vapidKeysFromPrivateScalar(scalar),
        catch: () => failure("The stored web push key is not a P-256 key."),
      }),
    ),
    Effect.tapError((cause) => Effect.logError("Could not load the web push key", { cause })),
    Effect.mapError(() => failure("Could not load the web push key.")),
    Effect.cached,
  );

  const storageError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) => Effect.logWarning("web push storage failed", { cause })),
      Effect.mapError(() => failure("Could not update this device's notifications.")),
    );

  const checkEndpoint = Effect.fn("WebPushService.checkEndpoint")(function* (endpoint: string) {
    const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
    if (url === null) return yield* failure("The push subscription has no valid address.");
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && transport.allowsPlaintext(url))
    ) {
      return yield* failure("The push subscription's address must use HTTPS.");
    }
    yield* transport
      .check(url)
      .pipe(Effect.mapError(() => failure("The push subscription's address is not public.")));
    return url;
  });

  const remove = (endpoint: string) =>
    database.pipe(
      Effect.flatMap((sql) => sql`DELETE FROM web_push_subscriptions WHERE endpoint = ${endpoint}`),
      Effect.asVoid,
    );

  const deliver = Effect.fn("WebPushService.deliver")(function* (
    row: SubscriptionRow,
    notification: WebPushNotification,
  ) {
    const { urgent, ...payload } = notification;
    const endpoint = URL.canParse(row.endpoint) ? new URL(row.endpoint) : null;
    if (endpoint === null) return "gone" as const;
    const vapid = yield* keys;
    const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
    const json = yield* encodePayload(payload).pipe(
      Effect.mapError(() => failure("The notification could not be encoded.")),
    );
    const body = yield* Effect.try({
      try: () =>
        encryptWebPushPayload({
          payload: new TextEncoder().encode(json),
          receiverPublicKey: base64UrlDecode(row.p256dh),
          authSecret: base64UrlDecode(row.auth),
        }),
      catch: () => failure("The push subscription's keys are not usable."),
    });
    const response = yield* client
      .execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            authorization: vapidAuthorization({
              keys: vapid,
              endpoint,
              subject: VAPID_SUBJECT,
              expiresAt: now + 12 * 60 * 60,
            }),
            ttl: String(PUSH_TTL_SECONDS),
            urgency: urgent ? "high" : "normal",
            // The push service keeps only the newest undelivered message per topic.
            topic: payload.tag,
            "content-encoding": "aes128gcm",
          }),
          HttpClientRequest.bodyUint8Array(body, "application/octet-stream"),
        ),
      )
      .pipe(Effect.timeout("10 seconds"), Effect.scoped);
    if (response.status === 404 || response.status === 410) return "gone" as const;
    if (response.status >= 200 && response.status < 300) return "sent" as const;
    yield* Effect.logWarning("push service refused a notification", {
      host: endpoint.host,
      status: response.status,
    });
    return "refused" as const;
  });

  const rows = database.pipe(
    Effect.flatMap((sql) =>
      sql<SubscriptionRow>`SELECT endpoint, p256dh, auth FROM web_push_subscriptions`.pipe(
        NodeSqliteClient.readOnly,
      ),
    ),
  );

  const sendTo = (row: SubscriptionRow, notification: WebPushNotification) =>
    deliver(row, notification).pipe(
      Effect.tap((outcome) => (outcome === "gone" ? remove(row.endpoint) : Effect.void)),
    );

  const publicKey: WebPushService["Service"]["publicKey"] = keys.pipe(
    Effect.map((value) => base64UrlEncode(value.publicKey)),
  );

  const subscribe: WebPushService["Service"]["subscribe"] = Effect.fn("WebPushService.subscribe")(
    function* (sessionId, subscription) {
      yield* checkEndpoint(subscription.endpoint);
      const p256dh = base64UrlDecode(subscription.keys.p256dh);
      const auth = base64UrlDecode(subscription.keys.auth);
      if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) {
        return yield* failure("The push subscription's keys are not valid.");
      }
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const sql = yield* database;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [count] = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM web_push_subscriptions
              WHERE endpoint <> ${subscription.endpoint}
            `;
            if ((count?.count ?? 0) >= MAX_SUBSCRIPTIONS) {
              return yield* failure("Too many devices receive notifications from this server.");
            }
            yield* sql`
              INSERT INTO web_push_subscriptions (endpoint, p256dh, auth, session_id, created_at)
              VALUES (${subscription.endpoint}, ${subscription.keys.p256dh},
                ${subscription.keys.auth}, ${sessionId}, ${createdAt})
              ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh,
                auth = excluded.auth, session_id = excluded.session_id
            `;
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) => storageError(Effect.fail(cause)),
          }),
        );
    },
  );

  const unsubscribe: WebPushService["Service"]["unsubscribe"] = Effect.fn(
    "WebPushService.unsubscribe",
  )(function* (endpoint) {
    yield* storageError(remove(endpoint));
  });

  const sendTest: WebPushService["Service"]["sendTest"] = Effect.fn("WebPushService.sendTest")(
    function* (endpoint) {
      const sql = yield* database;
      const [row] = yield* storageError(sql<SubscriptionRow>`
        SELECT endpoint, p256dh, auth FROM web_push_subscriptions WHERE endpoint = ${endpoint}
      `);
      if (row === undefined) return yield* failure("This device is not subscribed.");
      const outcome = yield* sendTo(row, {
        title: "T3 Code",
        body: "Notifications work on this device.",
        url: "/",
        tag: "web-push-test",
        urgent: true,
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("test notification failed", { cause }).pipe(Effect.as("failed")),
        ),
      );
      if (outcome === "gone")
        return yield* failure("The push service no longer knows this device.");
      if (outcome !== "sent")
        return yield* failure("The push service did not accept the notification.");
    },
  );

  const notify: WebPushService["Service"]["notify"] = Effect.fn("WebPushService.notify")(
    function* (notification) {
      const subscriptions = yield* rows.pipe(Effect.orElseSucceed(() => []));
      yield* Effect.forEach(
        subscriptions,
        (row) =>
          sendTo(row, notification).pipe(
            Effect.catch((cause) => Effect.logWarning("web push delivery failed", { cause })),
          ),
        { concurrency: 4, discard: true },
      );
    },
  );

  const hasSubscriptions: WebPushService["Service"]["hasSubscriptions"] = database.pipe(
    Effect.flatMap((sql) =>
      sql<{ readonly present: number }>`
        SELECT EXISTS (SELECT 1 FROM web_push_subscriptions) AS present
      `.pipe(NodeSqliteClient.readOnly),
    ),
    Effect.map(([row]) => row?.present === 1),
    Effect.orElseSucceed(() => false),
  );

  const removeSession: WebPushService["Service"]["removeSession"] = (sessionId) =>
    database.pipe(
      Effect.flatMap(
        (sql) => sql`DELETE FROM web_push_subscriptions WHERE session_id = ${sessionId}`,
      ),
      Effect.asVoid,
      Effect.catch((cause) => Effect.logWarning("could not drop a session's web push", { cause })),
      Effect.withSpan("WebPushService.removeSession"),
    );

  return WebPushService.of({
    publicKey,
    subscribe,
    unsubscribe,
    sendTest,
    notify,
    hasSubscriptions,
    removeSession,
  });
});

/** Keeps `web-push.sqlite` beside the main state database, which this fork never migrates. */
export const layer = Layer.effect(
  WebPushService,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const allowedHosts = yield* Config.String(ALLOWED_HOSTS_ENV).pipe(
      Config.withDefault(""),
      Config.map((value) => value.split(",").filter((host) => host.trim() !== "")),
    );
    return yield* makeWith({
      filename: path.join(path.dirname(dbPath), "web-push.sqlite"),
      allowedHosts,
    });
  }).pipe(Effect.orDie),
);
