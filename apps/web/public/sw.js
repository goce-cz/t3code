// T3 Code web push. Only shows notifications and opens them: no fetch handler and no cache, so
// this worker never serves app code and never stands between the app and an update.

const OPEN_MESSAGE = "t3code:web-push-open";
// Safari revokes push permission for a push it is not shown, so it always shows one.
const MUST_SHOW =
  /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Android/.test(navigator.userAgent);

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function readPayload(event) {
  try {
    const data = event.data ? event.data.json() : null;
    if (data && typeof data.title === "string") return data;
  } catch {
    // An unreadable payload still gets a notification below.
  }
  return { title: "T3 Code", body: "", url: "/", tag: "t3code" };
}

async function showPush(event) {
  const payload = readPayload(event);
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // The open app already shows its own toast or notification.
  if (
    !MUST_SHOW &&
    windows.some((client) => client.focused && client.visibilityState === "visible")
  ) {
    return;
  }
  await self.registration.showNotification(payload.title, {
    body: typeof payload.body === "string" ? payload.body : "",
    tag: typeof payload.tag === "string" ? payload.tag : undefined,
    icon: "/icon-192x192.png",
    data: { url: typeof payload.url === "string" ? payload.url : "/" },
  });
}

self.addEventListener("push", (event) => {
  event.waitUntil(showPush(event));
});

async function openNotification(notification) {
  const target = new URL(notification.data?.url ?? "/", self.location.origin);
  const url = target.origin === self.location.origin ? target.pathname + target.search : "/";
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const existing = windows.find((client) => client.focused) ?? windows[0];
  if (existing) {
    await existing.focus();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage takes no target origin; it reaches only this window.
    existing.postMessage({ type: OPEN_MESSAGE, url });
    return;
  }
  await self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openNotification(event.notification));
});
