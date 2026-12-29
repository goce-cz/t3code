import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";

import type { ChannelSurface } from "../channelSurface";
import { type LinkedThreadSurface, linkedThreadRouteParams } from "../linkedThreadSurface";
import { type ThreadSurface, useRightPanelStore } from "../rightPanelStore";
import { channelRouteParams } from "../state/channels";
import { buildThreadRouteParams } from "../threadRoutes";

/**
 * Moves a side thread's or channel's tab from `panelRef`'s panel to the main screen. The tab
 * closes, without the cleanup Close does, so the way back does not show it beside itself.
 */
export function useOpenSurfaceInMainView(panelRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  return (surface: ThreadSurface | LinkedThreadSurface | ChannelSurface) => {
    if (panelRef === null) return;
    useRightPanelStore.getState().closeSurface(panelRef, surface.id);
    if (surface.kind === "channel") {
      void navigate({
        to: "/channels/$environmentId/$channelId",
        params: channelRouteParams(surface),
      });
      return;
    }
    if (surface.kind === "linked-thread") {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams(surface),
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(panelRef.environmentId, surface.threadId)),
    });
  };
}
