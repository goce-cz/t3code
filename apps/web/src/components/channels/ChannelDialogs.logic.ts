import { channelMemberKey } from "@t3tools/client-runtime/state/channels";
import type { ChannelMemberRef } from "@t3tools/contracts/channel";

export interface PendingMemberChange {
  readonly kind: "invite" | "remove";
  readonly member: ChannelMemberRef;
  readonly title: string;
}

/** Marks a change for a thread, or takes back the change already marked for it. */
export function toggleMemberChange(
  pending: ReadonlyMap<string, PendingMemberChange>,
  change: PendingMemberChange,
): ReadonlyMap<string, PendingMemberChange> {
  const key = channelMemberKey(change.member);
  const next = new Map(pending);
  if (next.has(key)) next.delete(key);
  else next.set(key, change);
  return next;
}

/**
 * The marked changes that would still change membership. Membership can move while the dialog is
 * open (an agent invites or removes on its own), which turns a marked change into a no-op.
 */
export function effectiveMemberChanges(
  pending: ReadonlyMap<string, PendingMemberChange>,
  memberKeys: ReadonlySet<string>,
): ReadonlyArray<PendingMemberChange> {
  return [...pending.entries()]
    .filter(([key, change]) => memberKeys.has(key) === (change.kind === "remove"))
    .map(([, change]) => change);
}
