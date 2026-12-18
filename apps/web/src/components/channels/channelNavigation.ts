import type { ChannelMemberRef } from "@t3tools/contracts";
import type { UseNavigateResult } from "@tanstack/react-router";

/** Where clicking a message's author goes: the agent's own thread, for now in the main view. */
export function openChannelMemberThread(
  navigate: UseNavigateResult<string>,
  member: ChannelMemberRef,
) {
  void navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: member.environmentId, threadId: member.threadId },
  });
}
