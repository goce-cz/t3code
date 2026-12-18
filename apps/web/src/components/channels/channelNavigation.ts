import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  ThreadId,
  type ChannelId,
  type ChannelMemberRef,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { UseNavigateResult } from "@tanstack/react-router";

import { openSideThread } from "../../lib/sideChatPane";
import { buildThreadRouteParams } from "../../threadRoutes";

/**
 * The right panel a channel shows beside it, kept like a thread's own. It lives in the channel's
 * environment, so only members of that environment open in it.
 */
export function channelPanelRef(environmentId: EnvironmentId, channelId: ChannelId) {
  return scopeThreadRef(environmentId, ThreadId.make(`channel-panel:${channelId}`));
}

export function openThreadInMainView(
  navigate: UseNavigateResult<string>,
  threadRef: ScopedThreadRef,
) {
  void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
}

/** Opens a member's thread where the click asks: beside the channel, or in the main view. */
export function openChannelMemberThread(
  navigate: UseNavigateResult<string>,
  panelRef: ScopedThreadRef,
  member: ChannelMemberRef,
  intent: SideThreadOpenIntent,
) {
  openSideThread({
    threadRef: scopeThreadRef(member.environmentId, member.threadId),
    panelRef,
    intent,
    navigate: (threadRef) => openThreadInMainView(navigate, threadRef),
  });
}
