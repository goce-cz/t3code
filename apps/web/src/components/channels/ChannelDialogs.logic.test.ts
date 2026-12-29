import { channelMemberKey } from "@t3tools/client-runtime/state/channels";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  effectiveMemberChanges,
  type PendingMemberChange,
  toggleMemberChange,
} from "./ChannelDialogs.logic";

const ref = (threadId: string) => ({
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make(threadId),
});
const invite = (threadId: string): PendingMemberChange => ({
  kind: "invite",
  member: ref(threadId),
  title: threadId,
});
const remove = (threadId: string): PendingMemberChange => ({
  kind: "remove",
  member: ref(threadId),
  title: threadId,
});

it("sends only the changes left after toggles cancel out", () => {
  const members = new Set([channelMemberKey(ref("member"))]);
  let pending: ReadonlyMap<string, PendingMemberChange> = new Map();
  pending = toggleMemberChange(pending, invite("guest"));
  pending = toggleMemberChange(pending, invite("mistake"));
  pending = toggleMemberChange(pending, remove("member"));
  pending = toggleMemberChange(pending, remove("mistake"));

  expect(effectiveMemberChanges(pending, members)).toEqual([invite("guest"), remove("member")]);
});

it("drops marked changes that membership already matches", () => {
  const pending = toggleMemberChange(
    toggleMemberChange(new Map(), invite("joined-meanwhile")),
    remove("left-meanwhile"),
  );

  expect(
    effectiveMemberChanges(pending, new Set([channelMemberKey(ref("joined-meanwhile"))])),
  ).toEqual([]);
});
