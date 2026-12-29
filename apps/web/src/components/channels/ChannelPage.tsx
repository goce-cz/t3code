import type { ChannelId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { SidebarInset } from "../ui/sidebar";
import { channelPanelRef } from "./channelNavigation";
import { ChannelConversation } from "./ChannelConversation";
import { ChannelSidePanel } from "./ChannelSidePanel";

export function ChannelPage() {
  const gt = useGT();
  const params = useParams({ from: "/_chat/channels/$environmentId/$channelId" });
  const environmentId = params.environmentId as EnvironmentId;
  const channelId = params.channelId as ChannelId;
  const key = `${environmentId}\u0000${channelId}`;
  const panelRef = channelPanelRef(environmentId, channelId);
  return (
    <SidebarInset
      {...workspaceAreaProps("channel", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="relative flex min-h-0 flex-1">
        <ChannelConversation
          key={`view\u0000${key}`}
          environmentId={environmentId}
          channelId={channelId}
          memberPanelRef={panelRef}
          placement={{ kind: "page", panelRef }}
        />
        <ChannelSidePanel
          key={`panel\u0000${key}`}
          panelRef={panelRef}
          toggleUnavailableLabel={gt`Open an agent's thread first`}
        />
      </div>
    </SidebarInset>
  );
}
