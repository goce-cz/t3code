import * as Schema from "effect/Schema";

/**
 * A browser's push subscription (`PushSubscription.toJSON()`), sent by the device that made it.
 * The server POSTs to `endpoint`, so it only accepts an `https:` URL on a public address.
 */
export const WebPushSubscription = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMaxLength(2048)),
  keys: Schema.Struct({
    /** The browser's P-256 public key, base64url. */
    p256dh: Schema.String.check(Schema.isMaxLength(128)),
    /** The 16-byte authentication secret, base64url. */
    auth: Schema.String.check(Schema.isMaxLength(64)),
  }),
});
export type WebPushSubscription = typeof WebPushSubscription.Type;

export const WebPushGetPublicKeyInput = Schema.Struct({});

export const WebPushPublicKey = Schema.Struct({
  /** The environment's VAPID public key, base64url, for `applicationServerKey`. */
  publicKey: Schema.String,
});
export type WebPushPublicKey = typeof WebPushPublicKey.Type;

export const WebPushEndpointInput = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMaxLength(2048)),
});
export type WebPushEndpointInput = typeof WebPushEndpointInput.Type;

/** What the service worker receives and shows. Kept small: push services cap payloads near 4 KB. */
export const WebPushNotificationPayload = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  /** A path in the app to open on click. */
  url: Schema.String,
  /** One notification per thread or channel: a later one replaces it. */
  tag: Schema.String,
});
export type WebPushNotificationPayload = typeof WebPushNotificationPayload.Type;

export class WebPushError extends Schema.TaggedError<WebPushError>()("WebPushError", {
  message: Schema.String,
}) {}
