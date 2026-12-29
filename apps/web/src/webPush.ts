import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { primaryEnvironmentIdAtom } from "./state/primaryEnvironment";
import { webPushEnvironment } from "./state/webPush";

// Plain file in public/: no fetch handler and no caching, so it never serves app code.
const SERVICE_WORKER_URL = "/sw.js";
const OPEN_MESSAGE = "t3code:web-push-open";

export type WebPushSupport =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: "desktop" | "insecure" | "home-screen" | "browser";
    };

function isAppleMobile(): boolean {
  // iPadOS reports itself as a Mac; touch points tell it apart.
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { readonly standalone?: boolean }).standalone === true
  );
}

export function webPushSupport(): WebPushSupport {
  // The desktop app shows notifications itself, natively.
  if (window.desktopBridge) return { supported: false, reason: "desktop" };
  if (!window.isSecureContext) return { supported: false, reason: "insecure" };
  if (isAppleMobile() && !isStandalone()) return { supported: false, reason: "home-screen" };
  if (
    !("serviceWorker" in navigator) ||
    typeof PushManager === "undefined" ||
    typeof Notification === "undefined"
  ) {
    return { supported: false, reason: "browser" };
  }
  return { supported: true };
}

const currentSubscription = async () => {
  const registration = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_URL);
  return {
    registration,
    subscription: (await registration?.pushManager.getSubscription()) ?? null,
  };
};

export async function readWebPushState(): Promise<"blocked" | "off" | "on"> {
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  const { subscription } = await currentSubscription().catch(() => ({ subscription: null }));
  return subscription === null ? "off" : "on";
}

const subscriptionInput = (subscription: PushSubscription) => {
  const json = subscription.toJSON();
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
  };
};

const decodeKey = (base64Url: string) => {
  const base64 = base64Url.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

const sameKey = (left: ArrayBuffer | null, right: Uint8Array) => {
  if (left === null || left.byteLength !== right.byteLength) return false;
  const bytes = new Uint8Array(left);
  return bytes.every((byte, index) => byte === right[index]);
};

const quiet = { reportFailure: false } as const;

/** Must start inside the click: Safari only asks for permission from a user gesture. */
export async function enableWebPush(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Promise<"on" | "blocked" | "off" | "failed"> {
  const permission = await Notification.requestPermission();
  if (permission === "denied") return "blocked";
  if (permission !== "granted") return "off";
  const publicKey = await runAtomCommand(
    registry,
    webPushEnvironment.getPublicKey,
    { environmentId, input: {} },
    quiet,
  );
  if (publicKey._tag === "Failure") return "failed";
  const applicationServerKey = decodeKey(publicKey.value.publicKey);
  try {
    const registration = await navigator.serviceWorker.register(SERVICE_WORKER_URL, {
      scope: "/",
      updateViaCache: "none",
    });
    await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    // A subscription made for another key (a reset server) is refused by its push service.
    if (
      subscription !== null &&
      !sameKey(subscription.options.applicationServerKey, applicationServerKey)
    ) {
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
    const saved = await runAtomCommand(
      registry,
      webPushEnvironment.subscribe,
      { environmentId, input: subscriptionInput(subscription) },
      quiet,
    );
    if (saved._tag === "Failure") {
      await subscription.unsubscribe();
      return "failed";
    }
    return "on";
  } catch {
    return "failed";
  }
}

export async function disableWebPush(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Promise<void> {
  const { registration, subscription } = await currentSubscription().catch(() => ({
    registration: undefined,
    subscription: null,
  }));
  if (subscription !== null) {
    await runAtomCommand(
      registry,
      webPushEnvironment.unsubscribe,
      { environmentId, input: { endpoint: subscription.endpoint } },
      quiet,
    );
    await subscription.unsubscribe().catch(() => false);
  }
  await registration?.unregister().catch(() => false);
}

export async function sendWebPushTest(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Promise<boolean> {
  const { subscription } = await currentSubscription().catch(() => ({ subscription: null }));
  if (subscription === null) return false;
  const result = await runAtomCommand(
    registry,
    webPushEnvironment.sendTest,
    { environmentId, input: { endpoint: subscription.endpoint } },
    quiet,
  );
  return result._tag === "Success";
}

/**
 * Opens what a clicked notification points at in this window, and hands an existing
 * subscription to the server again: a new session after pairing owns it from then on.
 */
export function startWebPush(registry: AtomRegistry.AtomRegistry, router: AnyRouter): void {
  if (!webPushSupport().supported) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (
      typeof data === "object" &&
      data !== null &&
      "type" in data &&
      data.type === OPEN_MESSAGE &&
      "url" in data &&
      typeof data.url === "string" &&
      data.url.startsWith("/")
    ) {
      void router.navigate({ href: data.url });
    }
  });
  let synced = false;
  const unsubscribe = registry.subscribe(
    primaryEnvironmentIdAtom,
    (environmentId) => {
      if (environmentId === null || synced) return;
      synced = true;
      queueMicrotask(() => unsubscribe());
      void currentSubscription()
        .then(({ subscription }) =>
          subscription === null || Notification.permission !== "granted"
            ? undefined
            : runAtomCommand(
                registry,
                webPushEnvironment.subscribe,
                { environmentId, input: subscriptionInput(subscription) },
                quiet,
              ),
        )
        .catch(() => undefined);
    },
    { immediate: true },
  );
}
