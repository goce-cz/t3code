import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useContext, useEffect, useState } from "react";

import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { webPushEnvironment } from "../../state/webPush";
import {
  disableWebPush,
  enableWebPush,
  readWebPushState,
  sendWebPushTest,
  webPushSupport,
} from "../../webPush";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type PushState = "loading" | "blocked" | "off" | "on";

/** Web push from the environment that serves this page, for this browser or installed app. */
export function WebPushSettings() {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const support = webPushSupport();
  // The desktop app has native notifications; a page no environment serves has no server to push.
  if (environmentId === null || (!support.supported && support.reason === "desktop")) return null;
  return <WebPushRow key={environmentId} environmentId={environmentId} />;
}

function WebPushRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const registry = useContext(RegistryContext);
  const support = webPushSupport();
  const allowed = useAtomValue(webPushEnvironment.subscribe.permissionAtom(environmentId));
  const [state, setState] = useState<PushState>("loading");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the browser's push subscription, which lives outside React.
  useEffect(() => {
    if (!support.supported) return;
    let current = true;
    void readWebPushState().then((next) => {
      if (current) setState(next);
    });
    return () => {
      current = false;
    };
  }, [support.supported]);

  const unsupportedReason = support.supported
    ? null
    : support.reason === "home-screen"
      ? gt`On iPhone and iPad, add T3 Code to your Home Screen (Share, then Add to Home Screen) and open it from there to turn this on.`
      : support.reason === "insecure"
        ? gt`Needs a secure connection: open T3 Code over HTTPS, or at localhost on this computer.`
        : gt`This browser does not support push notifications.`;

  const description =
    unsupportedReason ??
    message ??
    (state === "blocked"
      ? gt`Notifications are blocked for this site. Allow them in your browser's site settings, then turn this on.`
      : gt`Alerts from this server when a thread finishes, fails, or needs you, and when an agent mentions you in a channel, even while T3 Code is closed.`);

  const toggle = async (checked: boolean) => {
    setMessage(null);
    setBusy(true);
    if (checked) {
      const next = await enableWebPush(registry, environmentId);
      if (next === "failed") {
        setMessage(gt`Could not turn on notifications on this device. Try again.`);
        setState("off");
      } else setState(next);
    } else {
      await disableWebPush(registry, environmentId);
      setState("off");
    }
    setBusy(false);
  };

  const test = async () => {
    setBusy(true);
    const sent = await sendWebPushTest(registry, environmentId);
    setBusy(false);
    setMessage(sent ? gt`Test notification sent.` : gt`The test notification could not be sent.`);
  };

  return (
    <SettingsRow
      {...searchableSetting("web-push-notifications")}
      description={description}
      control={
        <div className="flex items-center gap-2">
          {state === "on" ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void test()}>
              {gt`Send test`}
            </Button>
          ) : null}
          <Switch
            checked={state === "on"}
            disabled={!support.supported || !allowed || busy || state === "loading"}
            onCheckedChange={(checked) => void toggle(checked)}
            aria-label={gt`Notifications on this device`}
          />
        </div>
      }
    />
  );
}
