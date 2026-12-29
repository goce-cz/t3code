import { useAtomValue } from "@effect/atom-react";
import { createChannelEnvironmentAtoms } from "@t3tools/client-runtime/state/channels";
import type { ChannelId, ChannelMessageId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChannelShell } from "@t3tools/contracts/channel";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";

export const channelEnvironment = createChannelEnvironmentAtoms(connectionAtomRuntime);

/** Connected environments whose server serves channels; the others hide the feature. */
export const channelEnvironmentIdsAtom = Atom.make((get) => {
  const next = get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(environmentPresentations.presentationAtom(environmentId))?.serverConfig?.environment
        .capabilities.channels === true,
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every((id, index) => id === previous[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("web-channel-environment-ids"));

export interface ListedChannel extends ChannelShell {
  /** The environment the channel is read from and commanded on. */
  readonly environmentId: EnvironmentId;
}

const EMPTY_CHANNELS: ReadonlyArray<ListedChannel> = [];

/** Every channel of every channel-capable environment, as the live lists hold them. */
export const listedChannelsAtom = Atom.make((get) => {
  const environmentIds = get(channelEnvironmentIdsAtom);
  if (environmentIds.length === 0) return EMPTY_CHANNELS;
  return get(channelEnvironment.listsAcross(environmentIds)).flatMap(({ environmentId, result }) =>
    result._tag === "Success" && result.value !== null
      ? result.value.map((shell) => ({ ...shell, environmentId }))
      : [],
  );
}).pipe(Atom.withLabel("web-listed-channels"));

/** The channel environments this connection may create channels on. */
export const channelCreateEnvironmentIdsAtom = Atom.make((get) =>
  get(channelEnvironmentIdsAtom).filter((environmentId) =>
    get(channelEnvironment.create.permissionAtom(environmentId)),
  ),
).pipe(Atom.withLabel("web-channel-create-environment-ids"));

const listedChannelFamily = Atom.family((key: string) => {
  const [environmentId, channelId] = JSON.parse(key) as [EnvironmentId, ChannelId];
  return Atom.make(
    (get): { readonly channel: ListedChannel | null; readonly status: ChannelStatus } => {
      if (!get(channelEnvironmentIdsAtom).includes(environmentId)) {
        return { channel: null, status: "unavailable" };
      }
      const listed = get(listedChannelsAtom).find(
        (channel) => channel.environmentId === environmentId && channel.channelId === channelId,
      );
      if (listed !== undefined) return { channel: listed, status: "ready" };
      const loaded = get(channelEnvironment.list(environmentId))._tag === "Success";
      return { channel: null, status: loaded ? "missing" : "loading" };
    },
  ).pipe(Atom.withLabel(`web-listed-channel:${key}`));
});

type ChannelStatus = "ready" | "loading" | "missing" | "unavailable";

/** One channel's listing, and why there is none: still loading, gone, or not served. */
export function listedChannelAtom(environmentId: EnvironmentId, channelId: ChannelId) {
  return listedChannelFamily(JSON.stringify([environmentId, channelId]));
}

export function useListedChannel(environmentId: EnvironmentId, channelId: ChannelId) {
  return useAtomValue(listedChannelAtom(environmentId, channelId));
}

export function useChannelEnvironmentIds() {
  return useAtomValue(channelEnvironmentIdsAtom);
}

export function useListedChannels() {
  return useAtomValue(listedChannelsAtom);
}

export function channelRouteParams(channel: {
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
}) {
  return { environmentId: channel.environmentId, channelId: channel.channelId };
}

const EMPTY_EXPANDED: ReadonlySet<ChannelMessageId> = new Set();

const expandedThreadsFamily = Atom.family((key: string) =>
  Atom.make(EMPTY_EXPANDED).pipe(Atom.keepAlive, Atom.withLabel(`web-channel-expanded:${key}`)),
);

/** The roots whose replies are shown in a channel's list, for as long as the app runs. */
export function channelExpandedThreadsAtom(environmentId: EnvironmentId, channelId: ChannelId) {
  return expandedThreadsFamily(JSON.stringify([environmentId, channelId]));
}

export type ChannelDialog = "members" | "rename" | "description" | "info";

/**
 * A dialog asked for from outside the channel's page, such as the sidebar or the command
 * palette; the channel's page shows it once it is open.
 */
export const channelDialogRequestAtom = Atom.make<{
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
  readonly dialog: ChannelDialog;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("web-channel-dialog-request"));
