import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useOpenSurfaceInMainView } from "../../hooks/useOpenSurfaceInMainView";
import { resolveShortcutCommand } from "../../keybindings";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import { useRightPanelStore } from "../../rightPanelStore";
import { isRightPanelShortcutBlockedByContextMenu } from "../../shortcuts/rightPanelShortcuts";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../chat/composerFocusRedirect";
import SideThreadPane from "../chat/SideThreadPane";
import { RightPanelTabs } from "../RightPanelTabs";
import { openThreadInMainView } from "./channelNavigation";
import { ChannelConversation } from "./ChannelConversation";
import {
  ChannelPanelToggle,
  type ChannelPanelSurface,
  useChannelPanel,
} from "./ChannelPanelToggle";

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

// The diff panel and the terminal drawer belong to the full thread view, so both lead there.
function memberThreadPanel(
  navigate: ReturnType<typeof useNavigate>,
  memberRef: ScopedThreadRef,
): SideChatParentPanel {
  return {
    hostRef: memberRef,
    openToolDiff: () => openThreadInMainView(navigate, memberRef),
    runShellCommand: () => openThreadInMainView(navigate, memberRef),
  };
}

export function ChannelSidePanel(props: {
  readonly panelRef: ScopedThreadRef;
  readonly toggleUnavailableLabel: string;
}) {
  const { panelRef } = props;
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const panel = useChannelPanel(panelRef);
  const openSurfaceInMainView = useOpenSurfaceInMainView(panelRef);
  const { active: animated, durationMs } = usePanelAnimationSettings();
  const presenceValue = { selected: panel.selected, surfaces: panel.surfaces };
  const presence = usePanelPresence(panel.open, presenceValue, animated, null, durationMs);
  const rendered = presence.value?.selected ?? null;

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || panel.selected === null) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: { ...getShortcutContext(), rightPanelOpen: panel.open },
    });
    if (command === "rightPanel.close" && !panel.open) return;
    if (command !== "rightPanel.toggle" && command !== "rightPanel.close") return;
    if (isRightPanelShortcutBlockedByContextMenu(command)) return;
    if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR) !== null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (command === "rightPanel.close") panel.closeSurfaces([panel.selected]);
    else panel.toggle();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the document right panel shortcuts
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!presence.present || rendered === null) return null;
  return (
    <RightPanelTabs
      mode="inline"
      open={panel.open}
      keybindings={keybindings}
      getShortcutContext={getShortcutContext}
      widthStorageKey="t3code:channel-panel-width"
      defaultWidth={typeof window === "undefined" ? 560 : Math.floor(window.innerWidth / 2)}
      layoutControls={
        panel.open ? (
          <div className="mr-px flex items-center gap-1">
            <ChannelPanelToggle
              panelRef={panelRef}
              unavailableLabel={props.toggleUnavailableLabel}
            />
          </div>
        ) : null
      }
      surfaces={presence.value?.surfaces ?? []}
      environmentId={panelRef.environmentId}
      activeSurfaceId={rendered.id}
      pendingSurfaceIds={EMPTY_SET}
      previewSessions={EMPTY_RECORD}
      desktopByTabId={EMPTY_RECORD}
      terminalLabelsById={EMPTY_MAP}
      onActivate={(surface) => useRightPanelStore.getState().activateSurface(panelRef, surface.id)}
      onCloseSurface={(surface) => panel.closeSurfaces([surface])}
      onCloseSelectedSurfaces={panel.closeSurfaces}
      onOpenInMainView={openSurfaceInMainView}
      onCloseOtherSurfaces={(surface) =>
        panel.closeSurfaces(panel.surfaces.filter((entry) => entry.id !== surface.id))
      }
      onCloseSurfacesToRight={(surface) =>
        panel.closeSurfaces(
          panel.surfaces.slice(panel.surfaces.indexOf(surface as ChannelPanelSurface) + 1),
        )
      }
      onCloseAllSurfaces={() => panel.closeSurfaces(panel.surfaces)}
      onMoveSurfaces={(surfaceIds, targetId) =>
        useRightPanelStore.getState().moveSurfaces(panelRef, surfaceIds, targetId)
      }
      onCopyFilePath={() => undefined}
      onAddBrowser={() => undefined}
      onAddBrowserInProfile={() => undefined}
      onAddTerminal={() => undefined}
      onAddDiff={() => undefined}
      onAddFiles={() => undefined}
      onAddPullRequest={() => undefined}
      onAddPullRequests={() => undefined}
      onAddDevice={() => undefined}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
      pullRequestsAvailable={false}
      deviceAvailable={false}
    >
      {rendered.kind === "channel" ? (
        <ChannelConversation
          key={rendered.id}
          environmentId={rendered.environmentId}
          channelId={rendered.channelId}
          memberPanelRef={panelRef}
          placement={{ kind: "panel", onClose: () => panel.closeSurfaces([rendered]) }}
        />
      ) : (
        <SideThreadPane
          key={rendered.id}
          parentRef={panelRef}
          parentIsThread={false}
          surface={rendered}
          parentPanel={memberThreadPanel(
            navigate,
            scopeThreadRef(panelRef.environmentId, rendered.threadId),
          )}
          onClose={() => panel.closeSurfaces([rendered])}
          onOpenInMainView={() => openSurfaceInMainView(rendered)}
        />
      )}
    </RightPanelTabs>
  );
}
