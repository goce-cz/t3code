import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import { ThreadId, type ChannelId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChannelMemberRef } from "@t3tools/contracts/channel";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { UseNavigateResult } from "@tanstack/react-router";

import type { ChannelSurfaceTarget } from "../../channelSurface";
import { getClientSettings } from "../../hooks/useSettings";
import { openSideThread } from "../../lib/sideChatPane";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { channelRouteParams } from "../../state/channels";
import { isThreadPoppedOut } from "../../threadPopoutStore";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../../threadRoutes";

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

/** The right panel of what the main screen shows, a thread or a channel; null for anything else. */
export function mainViewPanelRef(params: unknown): ScopedThreadRef | null {
  const { environmentId, threadId, channelId } = (params ?? {}) as Partial<
    Record<"environmentId" | "threadId" | "channelId", string>
  >;
  if (environmentId && channelId) {
    return channelPanelRef(environmentId as EnvironmentId, channelId as ChannelId);
  }
  return resolveThreadRouteRef({ environmentId, threadId });
}

/**
 * Opens a channel where the click asks: as a tab in `panelRef`'s panel, or on its own page. The
 * plain click's place follows the setting side threads use; without a panel it is the page.
 */
export function openChannel(input: {
  readonly navigate: UseNavigateResult<string>;
  readonly channel: ChannelSurfaceTarget;
  readonly panelRef: ScopedThreadRef | null;
  readonly intent: SideThreadOpenIntent;
}) {
  const { channel, panelRef } = input;
  const ownPanel = channelPanelRef(channel.environmentId, channel.channelId);
  const panelAvailable =
    panelRef !== null &&
    !(
      panelRef.environmentId === ownPanel.environmentId && panelRef.threadId === ownPanel.threadId
    ) &&
    !isThreadPoppedOut(rightPanelHostRef(panelRef));
  const target = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable,
  });
  if (target === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openChannel(panelRef, channel);
    return;
  }
  void input.navigate({
    to: "/channels/$environmentId/$channelId",
    params: channelRouteParams(channel),
  });
}
