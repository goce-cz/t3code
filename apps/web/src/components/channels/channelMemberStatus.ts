import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { ChannelMemberRef, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Atom } from "effect/reactivity";
import { useShallow } from "zustand/react/shallow";

import { useEnvironmentCatalogReady } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentSummaries } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import {
  resolveSidebarThreadStatus,
  resolveShelvedThreadStatusPresentation,
  type TopStatusIconName,
} from "../sidebar/SidebarThreadRow";

interface MemberShell {
  readonly shell: EnvironmentThreadShell;
  readonly snoozed: boolean;
  readonly wokeAt: string | null;
}

const MAX_TIMER_MS = 2_147_483_647;

// One subscription for every member a view shows. Snooze state depends on the clock, so the atom
// re-reads itself when the next member's snooze ends.
const memberShellsAtom = Atom.family((key: string) => {
  const refs = (JSON.parse(key) as ReadonlyArray<string>).map(parseThreadKey);
  let previous: ReadonlyArray<MemberShell | null> = [];
  return Atom.make((get) => {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    let nextWakeMs = Number.POSITIVE_INFINITY;
    const next = refs.map((ref): MemberShell | null => {
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
      if (shell === null) return null;
      const snoozed = effectiveSnoozed(shell, { now });
      if (snoozed && shell.snoozedUntil != null) {
        nextWakeMs = Math.min(nextWakeMs, Date.parse(shell.snoozedUntil));
      }
      return { shell, snoozed, wokeAt: threadWokeAt(shell, { now }) };
    });
    if (Number.isFinite(nextWakeMs)) {
      const timer = setTimeout(
        () => get.refreshSelf(),
        Math.min(nextWakeMs - nowMs + 50, MAX_TIMER_MS),
      );
      get.addFinalizer(() => clearTimeout(timer));
    }
    const unchanged =
      previous.length === next.length &&
      previous.every((entry, index) => {
        const other = next[index];
        return entry === null || other == null
          ? entry === other
          : entry.shell === other.shell &&
              entry.snoozed === other.snoozed &&
              entry.wokeAt === other.wokeAt;
      });
    if (unchanged) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-channel-member-shells:${key}`));
});

export interface ChannelMemberStatus {
  readonly label: string;
  readonly icon: TopStatusIconName;
  readonly className: string;
}

/**
 * Each member thread's status as the sidebar shows it, by `channelMemberKey`. A member on a
 * machine this client is not connected to shows as disconnected; a member with nothing to show
 * has no entry.
 */
export function useChannelMemberStatuses(
  ownerEnvironmentId: EnvironmentId,
  members: ReadonlyArray<ChannelMemberRef>,
): ReadonlyMap<string, ChannelMemberStatus> {
  const gt = useGT();
  const keys = [...new Set(members.map((member) => threadKey(member)))].toSorted();
  const shells = useAtomValue(memberShellsAtom(JSON.stringify(keys)));
  const localVisits = useUiStateStore(
    useShallow((state) =>
      keys.map((key) => state.threadLastVisitedAtById[scopedThreadKey(parseThreadKey(key))]),
    ),
  );
  const catalogReady = useEnvironmentCatalogReady();
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const unknownEnvironment = members.some(
    (member) =>
      !environments.some((environment) => environment.environmentId === member.environmentId),
  );
  // Machines the client has never connected to are named by the channel owner's links.
  const linkedNames = useLinkedEnvironments(unknownEnvironment ? ownerEnvironmentId : null);
  const statuses = new Map<string, ChannelMemberStatus>();
  keys.forEach((key, index) => {
    const { environmentId } = parseThreadKey(key);
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    const phase = environment?.connectionState;
    // A first connect is usually brief; marking it would flash every remote member at launch.
    if (catalogReady && phase !== "connected" && phase !== "connecting") {
      const name = environment?.environmentLabel ?? linkedNames.get(environmentId);
      statuses.set(key, {
        label:
          name === undefined
            ? gt`Not connected to the machine this agent runs on`
            : gt`Not connected to ${{ name }}`,
        icon: "connection",
        className: "text-muted-foreground",
      });
      return;
    }
    const entry = shells[index];
    if (entry == null || entry.shell.archivedAt !== null) return;
    const { shell } = entry;
    const { topStatus } = resolveSidebarThreadStatus(
      shell,
      resolveThreadLastVisitedAt(shell.lastVisitedAt, localVisits[index]),
      entry.wokeAt,
      gt,
    );
    const status =
      topStatus ??
      resolveShelvedThreadStatusPresentation(gt, {
        snoozed: entry.snoozed,
        settled: shell.settledOverride === "settled",
      });
    if (status !== null) statuses.set(key, status);
  });
  return statuses;
}
