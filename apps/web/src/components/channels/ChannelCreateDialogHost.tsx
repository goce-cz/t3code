import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { create } from "zustand";

import { randomUUID } from "../../lib/utils";
import type { ListedChannel } from "../../state/channels";
import { DialogWindow } from "../DialogWindow";
import { openChannel } from "./channelNavigation";

const ChannelCreateDialog = lazy(() => import("./ChannelCreateDialog"));

interface Request {
  readonly key: string;
  /** Where the new channel opens; its own page when absent. */
  readonly onCreated?: ((channel: ListedChannel) => void) | undefined;
}

const useRequest = create<{ request: Request | null }>(() => ({ request: null }));

/** Opens "New channel" from anywhere: the sidebar, the command palette or its shortcut. */
export function openChannelCreateDialog(options?: {
  readonly onCreated?: (channel: ListedChannel) => void;
}) {
  useRequest.setState({ request: { key: randomUUID(), onCreated: options?.onCreated } });
}

export function ChannelCreateDialogHost() {
  const request = useRequest((state) => state.request);
  const navigate = useNavigate();
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <Suspense fallback={null}>
        <ChannelCreateDialog
          onClose={close}
          onCreated={(channel) => {
            close();
            if (request.onCreated) request.onCreated(channel);
            else openChannel({ navigate, channel, panelRef: null, intent: "main" });
          }}
        />
      </Suspense>
    </DialogWindow>
  );
}
