import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useOpenSurfaceInMainView } from "../../hooks/useOpenSurfaceInMainView";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import {
  selectThreadRightPanelState,
  type RightPanelSurface,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { isRightPanelShortcutBlockedByContextMenu } from "../../shortcuts/rightPanelShortcuts";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { PanelLayoutControls } from "../chat/PanelLayoutControls";
import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "../chat/composerFocusRedirect";
import SideThreadPane from "../chat/SideThreadPane";
import { RightPanelTabs } from "../RightPanelTabs";
import { openThreadInMainView } from "./channelNavigation";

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

const isThreadSurface = (surface: RightPanelSurface): surface is ThreadSurface =>
  surface.kind === "thread";

/**
 * The channel's right panel holds agent threads only. Other tabs a thread in it opens land in the
 * same panel state and wait there, unseen, as they would in a thread pop-out.
 */
export function useChannelPanel(panelRef: ScopedThreadRef) {
  const state = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadKey, panelRef),
  );
  const surfaces = state.surfaces.filter(isThreadSurface);
  const selected =
    surfaces.find((surface) => surface.id === state.activeSurfaceId) ?? surfaces.at(-1) ?? null;
  const open = state.isOpen && selected !== null;
  const toggle = () => {
    const store = useRightPanelStore.getState();
    if (open) {
      store.close(panelRef);
      return;
    }
    if (selected === null) return;
    store.activateSurface(panelRef, selected.id);
    store.show(panelRef);
  };
  const closeSurfaces = (closing: readonly RightPanelSurface[]) =>
    useRightPanelStore.getState().closeSurfaces(
      panelRef,
      closing.map((surface) => surface.id),
    );
  return { surfaces, selected, open, toggle, closeSurfaces };
}

export function ChannelPanelToggle(props: {
  readonly panelRef: ScopedThreadRef;
  readonly unavailableLabel: string;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const panel = useChannelPanel(props.panelRef);
  return (
    <PanelLayoutControls
      showTerminalControl={false}
      showThreadPanelControl={false}
      terminalAvailable={false}
      terminalOpen={false}
      terminalShortcutLabel={null}
      threadPanelOpen={false}
      threadPanelPresentation="inline"
      threadPanelShortcutLabel={null}
      onToggleThreadPanel={() => undefined}
      rightPanelAvailable={panel.selected !== null}
      rightPanelOpen={panel.open}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      rightPanelUnavailableLabel={props.unavailableLabel}
      onToggleTerminal={() => undefined}
      onToggleRightPanel={panel.toggle}
    />
  );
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
  const memberRef = scopeThreadRef(panelRef.environmentId, rendered.threadId);
  // The diff panel and the terminal drawer belong to the full thread view, so both lead there.
  const parentPanel: SideChatParentPanel = {
    hostRef: memberRef,
    openToolDiff: () => openThreadInMainView(navigate, memberRef),
    runShellCommand: () => openThreadInMainView(navigate, memberRef),
  };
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
          panel.surfaces.slice(panel.surfaces.indexOf(surface as ThreadSurface) + 1),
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
      <SideThreadPane
        key={rendered.id}
        parentRef={panelRef}
        parentIsThread={false}
        surface={rendered}
        parentPanel={parentPanel}
        onClose={() => panel.closeSurfaces([rendered])}
        onOpenInMainView={() => openSurfaceInMainView(rendered)}
      />
    </RightPanelTabs>
  );
}
