import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ChannelSurface } from "../../channelSurface";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  selectThreadRightPanelState,
  type RightPanelSurface,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { PanelLayoutControls } from "../chat/PanelLayoutControls";

export type ChannelPanelSurface = ThreadSurface | ChannelSurface;

const isChannelPanelSurface = (surface: RightPanelSurface): surface is ChannelPanelSurface =>
  surface.kind === "thread" || surface.kind === "channel";

/**
 * The channel's right panel holds agent threads and other channels only. Other tabs a thread in
 * it opens land in the same panel state and wait there, unseen, as they would in a thread pop-out.
 */
export function useChannelPanel(panelRef: ScopedThreadRef) {
  const state = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadKey, panelRef),
  );
  const surfaces = state.surfaces.filter(isChannelPanelSurface);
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
