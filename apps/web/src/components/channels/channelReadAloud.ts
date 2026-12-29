import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useEffect, useSyncExternalStore } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { readAloudController, warmReadAloud } from "../../speech/readAloud";
import { toastReadAloudError } from "../chat/ReadAloudButton";

/** Read-aloud ids of channel messages start with this, apart from thread replies' ids. */
export const CHANNEL_READ_ALOUD_PREFIX = "channel:";

export const channelReadAloudScope = (environmentId: EnvironmentId, channelId: string) =>
  `${CHANNEL_READ_ALOUD_PREFIX}${environmentId}:${channelId}:`;

/** Whether a message of the channel with read-aloud `scope` is being read, paused or prepared. */
export function useChannelReading(scope: string) {
  return useSyncExternalStore(readAloudController.subscribe, () => {
    const { id, status } = readAloudController.getSnapshot();
    return (
      id?.startsWith(scope) === true &&
      (status === "loading" || status === "playing" || status === "paused")
    );
  });
}

/** Reading message `id` aloud from its markdown, or null when it has none or reading is off. */
export function useChannelReadAloud(id: string, markdown: string | null) {
  const settings = useClientSettings((value) => value.readAloud);
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while messages are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(settings), [settings]);
  if (settings.provider === "off" || markdown === null) return null;
  const action = readAloudButtonAction(state, id);
  return {
    label:
      action === "stop" || action === "cancel"
        ? gt`Stop reading`
        : action === "resume"
          ? gt`Resume reading`
          : gt`Read aloud`,
    reading: action !== "read",
    toggle: async () => {
      await readAloudController.toggle(id, markdown, settings);
      toastReadAloudError(id, gt`Could not read aloud`);
    },
  };
}
