import {
  channelMentionPattern,
  isUnknownUnionMember,
  ThreadId,
  WS_METHODS,
  type ChannelId,
  type ChannelMember,
  type ChannelMemberRef,
  type ChannelMessage,
  type ChannelMessageId,
  type ChannelMessagesPage,
  type ChannelRef,
  type ChannelShell,
  type ChannelsStreamEvent,
  type ChannelStreamEvent,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { type AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  type AtomCommandResult,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";
import { isThreadWorking } from "./threadInbox.ts";

/** Identifies a channel across environments: the owner and its id. */
export function channelKey(ref: {
  readonly ownerEnvironmentId: string;
  readonly channelId: string;
}) {
  return `${ref.ownerEnvironmentId}\u0000${ref.channelId}`;
}

export function channelMemberKey(ref: ChannelMemberRef) {
  return `${ref.environmentId}\u0000${ref.threadId}`;
}

export function reduceChannelList(
  state: ReadonlyArray<ChannelShell> | null,
  event: ChannelsStreamEvent,
): ReadonlyArray<ChannelShell> | null {
  if (isUnknownUnionMember(event)) return state;
  switch (event.type) {
    case "snapshot":
      return event.channels;
    case "changed": {
      if (state === null) return state;
      const key = channelKey(event.channel);
      const index = state.findIndex((shell) => channelKey(shell) === key);
      if (index < 0) return [...state, event.channel];
      const next = [...state];
      next[index] = event.channel;
      return next;
    }
    case "removed": {
      if (state === null) return state;
      const key = channelKey(event.channel);
      return state.filter((shell) => channelKey(shell) !== key);
    }
  }
}

/** The sidebar's rows: archived channels leave, pinned ones lead, the rest by name. */
export function sidebarChannels<S extends ChannelShell>(
  shells: ReadonlyArray<S>,
): ReadonlyArray<S> {
  return shells
    .filter((shell) => !shell.archived)
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        a.name.localeCompare(b.name) ||
        channelKey(a).localeCompare(channelKey(b)),
    );
}

/** Bold in the sidebar. A muted channel is never marked unread; its tags still show a badge. */
export function channelShowsUnread(shell: Pick<ChannelShell, "muted" | "unreadCount">) {
  return !shell.muted && shell.unreadCount > 0;
}

/**
 * Channels whose unread tags of the user grew since `previous`, with how many are new. A channel
 * not seen before counts from zero, so one created with a tag in it notifies too.
 */
export function newChannelTags<S extends ChannelShell>(
  previous: ReadonlyMap<string, number>,
  shells: ReadonlyArray<S>,
): ReadonlyArray<{ readonly shell: S; readonly added: number }> {
  return shells.flatMap((shell) => {
    const added = shell.unreadTagCount - (previous.get(channelKey(shell)) ?? 0);
    return added > 0 ? [{ shell, added }] : [];
  });
}

export interface ChannelViewState {
  /** Oldest first, by `seq`. */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** Cursor for `channels.history`; null when the snapshot reached the first message. */
  readonly before: number | null;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly userLastReadSeq: number;
  /** Null until the stream says; the channel's shell carries it meanwhile. */
  readonly deliveryHeld: boolean | null;
  /** Amendments to messages older than `messages`, laid over pages read with history. */
  readonly amendments: ReadonlyMap<ChannelMessageId, ChannelMessage>;
}

function insertMessage(messages: ReadonlyArray<ChannelMessage>, message: ChannelMessage) {
  const last = messages.at(-1);
  if (last === undefined || last.seq < message.seq) return [...messages, message];
  const index = messages.findIndex((held) => held.seq >= message.seq);
  const next = [...messages];
  if (messages[index]?.seq === message.seq) next[index] = message;
  else next.splice(index, 0, message);
  return next;
}

export function reduceChannelStream(
  state: ChannelViewState | null,
  event: ChannelStreamEvent,
): ChannelViewState | null {
  if (isUnknownUnionMember(event)) return state;
  if (event.type === "snapshot") {
    return {
      messages: event.messages,
      before: event.before,
      members: event.members,
      userLastReadSeq: event.userLastReadSeq,
      deliveryHeld: null,
      amendments: state?.amendments ?? new Map(),
    };
  }
  if (state === null) return state;
  switch (event.type) {
    case "message.posted":
      return { ...state, messages: insertMessage(state.messages, event.message) };
    case "message.amended": {
      const index = state.messages.findIndex((message) => message.id === event.message.id);
      if (index >= 0) {
        const messages = [...state.messages];
        messages[index] = event.message;
        return { ...state, messages };
      }
      const amendments = new Map(state.amendments);
      amendments.set(event.message.id, event.message);
      return { ...state, amendments };
    }
    case "member.changed": {
      const key = channelMemberKey(event.member);
      const index = state.members.findIndex((member) => channelMemberKey(member) === key);
      const members = [...state.members];
      if (index < 0) members.push(event.member);
      else members[index] = event.member;
      return { ...state, members };
    }
    case "member.removed": {
      const key = channelMemberKey(event.member);
      return {
        ...state,
        members: state.members.filter((member) => channelMemberKey(member) !== key),
      };
    }
    case "readMarker.moved": {
      const reader = event.reader;
      if (isUnknownUnionMember(reader)) return state;
      if (reader.kind === "user") return { ...state, userLastReadSeq: event.lastReadSeq };
      const key = channelMemberKey(reader);
      return {
        ...state,
        members: state.members.map((member) =>
          channelMemberKey(member) === key ? { ...member, lastReadSeq: event.lastReadSeq } : member,
        ),
      };
    }
    case "hold.changed":
      return { ...state, deliveryHeld: event.deliveryHeld };
  }
}

export interface ChannelOlderPages {
  readonly messages: ReadonlyArray<ChannelMessage>;
  readonly before: number | null;
}

/**
 * Older pages laid under the live window. A page that no longer reaches the window (the stream
 * resubscribed far ahead) is dropped, so the list never shows a gap as if it were history.
 */
export function mergeChannelMessages(
  live: ChannelViewState,
  older: ChannelOlderPages | null,
): ChannelOlderPages {
  const first = live.messages[0];
  const olderLast = older?.messages.at(-1);
  if (
    older === null ||
    olderLast === undefined ||
    first === undefined ||
    olderLast.seq < first.seq - 1
  ) {
    return { messages: live.messages, before: live.before };
  }
  const earlier = older.messages
    .filter((message) => message.seq < first.seq)
    .map((message) => live.amendments.get(message.id) ?? message);
  return { messages: [...earlier, ...live.messages], before: older.before };
}

export function messageTagsUser(message: Pick<ChannelMessage, "tags">) {
  return message.tags.some((tag) => tag.kind === "user");
}

/**
 * Each agent's read marker sits on the last shown message it has read, keyed by that message's
 * seq. A marker above the first shown message has no row to sit on and is left out.
 */
export function channelReadMarkers(
  messages: ReadonlyArray<Pick<ChannelMessage, "seq">>,
  members: ReadonlyArray<ChannelMember>,
): ReadonlyMap<number, ReadonlyArray<ChannelMember>> {
  const markers = new Map<number, Array<ChannelMember>>();
  const first = messages[0];
  if (first === undefined) return markers;
  for (const member of members) {
    if (member.lastReadSeq < first.seq) continue;
    let seq: number | null = null;
    for (const message of messages) {
      if (message.seq > member.lastReadSeq) break;
      seq = message.seq;
    }
    if (seq === null) continue;
    const at = markers.get(seq);
    if (at) at.push(member);
    else markers.set(seq, [member]);
  }
  return markers;
}

/** Why an agent's read marker is where it is: read through the latest message, or why not. */
export type ChannelReaderStanding =
  | "caught-up"
  | "held"
  | "archived"
  | "working"
  | "settled"
  | "pending";

/**
 * The standing of `member` against the channel's latest message. `thread` is the member's thread
 * shell, null when this client does not have it, which leaves only what the channel itself knows.
 */
export function channelReaderStanding(input: {
  readonly lastReadSeq: number;
  readonly latestSeq: number;
  readonly deliveryHeld: boolean;
  readonly thread:
    | (Parameters<typeof isThreadWorking>[0] &
        Pick<EnvironmentThreadShell, "archivedAt" | "settledOverride">)
    | null;
}): ChannelReaderStanding {
  if (input.lastReadSeq >= input.latestSeq) return "caught-up";
  if (input.deliveryHeld) return "held";
  const { thread } = input;
  if (thread === null) return "pending";
  if (thread.archivedAt !== null) return "archived";
  if (isThreadWorking(thread)) return "working";
  if (thread.settledOverride === "settled") return "settled";
  return "pending";
}

/** The `@` query at the caret, when the caret ends a word that starts with `@`. */
export function channelMentionQuery(
  text: string,
  caret: number,
): { readonly start: number; readonly query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([\p{L}\p{N}_-]*)$/u.exec(before);
  if (match === null) return null;
  return { start: caret - match[2]!.length - 1, query: match[2]!.toLowerCase() };
}

export type ChannelMentionTarget =
  | { readonly kind: "user" }
  | { readonly kind: "channel" }
  | { readonly kind: "thread"; readonly threadId: ThreadId };

export type ChannelTextSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "mention"; readonly target: ChannelMentionTarget };

/** A message's text as plain runs and the mention tokens between them. */
export function splitChannelMentions(text: string): ReadonlyArray<ChannelTextSegment> {
  const segments: Array<ChannelTextSegment> = [];
  let at = 0;
  for (const match of text.matchAll(channelMentionPattern())) {
    if (match.index > at) segments.push({ kind: "text", text: text.slice(at, match.index) });
    const target = match[1]!;
    segments.push({
      kind: "mention",
      target:
        target === "user" || target === "channel"
          ? { kind: target }
          : { kind: "thread", threadId: ThreadId.make(target) },
    });
    at = match.index + match[0].length;
  }
  if (at < text.length) segments.push({ kind: "text", text: text.slice(at) });
  return segments;
}

/**
 * Messages from before mentions were inline carry tags their text does not show. Those, and only
 * those, get the tags written in front of the text.
 */
export function withLegacyTagMentions(
  text: string,
  message: Pick<ChannelMessage, "text" | "tags" | "amendment">,
): string {
  const hasToken = (value: string) => channelMentionPattern().test(value);
  if (hasToken(message.text) || hasToken(message.amendment?.text ?? "")) return text;
  const tokens = message.tags.flatMap((tag) =>
    isUnknownUnionMember(tag) ? [] : [tag.kind === "user" ? "<@user>" : `<@${tag.threadId}>`],
  );
  return tokens.length === 0 ? text : `${tokens.join(" ")} ${text}`;
}

/**
 * Names the composer inserted from its `@` menu, replaced by their tokens where the exact name is
 * still written. Each pick claims the first occurrence left, so a name typed by hand stays text.
 */
export function channelMentionsToTokens(
  text: string,
  picked: ReadonlyArray<{ readonly name: string; readonly token: string }>,
): string {
  let next = text;
  for (const { name, token } of picked) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    next = next.replace(
      new RegExp(`(?<![\\p{L}\\p{N}_<])${escaped}(?![\\p{L}\\p{N}_-])`, "u"),
      () => token,
    );
  }
  return next;
}

const CHANNEL_MARK_READ_THROTTLE_MS = 2_000;

/**
 * When to tell the server the user has read up to the latest message: at once, after the
 * throttle since the last send, or not at all when nothing new is unread.
 */
export function planChannelMarkRead(input: {
  readonly latestSeq: number;
  readonly userLastReadSeq: number;
  readonly sentSeq: number;
  readonly sentAt: number;
  readonly now: number;
}):
  | { readonly kind: "none" }
  | { readonly kind: "now"; readonly seq: number }
  | { readonly kind: "later"; readonly delayMs: number } {
  if (input.latestSeq <= input.userLastReadSeq || input.latestSeq <= input.sentSeq) {
    return { kind: "none" };
  }
  const wait = input.sentAt + CHANNEL_MARK_READ_THROTTLE_MS - input.now;
  return wait > 0 ? { kind: "later", delayMs: wait } : { kind: "now", seq: input.latestSeq };
}

interface OlderPagesState {
  readonly older: ChannelOlderPages | null;
  readonly loading: boolean;
}

/**
 * Live channel lists per environment, the open channel's stream reduced into messages, members
 * and hold state, an older-history pager and the channel commands. Every target is keyed by the
 * environment that owns the channel.
 */
export function createChannelEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const perChannel = {
    mode: "serial",
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly channel: ChannelRef };
    }) => JSON.stringify([environmentId, input.channel.channelId]),
  } as const;
  const perEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;

  const list = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:channels:list",
    subscribe: (input: Record<string, never>) =>
      subscribe(WS_METHODS.channelsSubscribe, input).pipe(
        Stream.mapAccum(
          (): ReadonlyArray<ChannelShell> | null => null,
          (state, event) => {
            const next = reduceChannelList(state, event);
            return [next, next === null ? [] : [next]] as const;
          },
        ),
      ),
  });
  const listFor = (environmentId: EnvironmentId) => list({ environmentId, input: {} });

  // Keyed by a JSON array of environment ids, like the workflows list, to read them as one.
  const listsAcross = Atom.family((environmentIdsKey: string) => {
    const sources = (JSON.parse(environmentIdsKey) as EnvironmentId[]).map((environmentId) => ({
      environmentId,
      atom: listFor(environmentId),
    }));
    return Atom.make((get) =>
      sources.map(({ environmentId, atom }) => ({ environmentId, result: get(atom) })),
    ).pipe(Atom.withLabel(`environment-data:channels:list-across:${environmentIdsKey}`));
  });

  const channel = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:channels:channel",
    idleTtlMs: 60_000,
    subscribe: (input: { readonly channel: ChannelRef }) =>
      subscribe(WS_METHODS.channelsSubscribeChannel, input).pipe(
        Stream.mapAccum(
          (): ChannelViewState | null => null,
          (state, event) => {
            const next = reduceChannelStream(state, event);
            return [next, next === null || next === state ? [] : [next]] as const;
          },
        ),
      ),
  });
  const channelFor = (environmentId: EnvironmentId, channelId: ChannelId) =>
    channel({
      environmentId,
      input: { channel: { ownerEnvironmentId: environmentId, channelId } },
    });

  const olderPages = Atom.family((key: string) =>
    Atom.make<OlderPagesState>({ older: null, loading: false }).pipe(
      Atom.withLabel(`environment-data:channels:older:${key}`),
    ),
  );

  const view = Atom.family((key: string) => {
    const [environmentId, channelId] = JSON.parse(key) as [EnvironmentId, ChannelId];
    const live = channelFor(environmentId, channelId);
    const older = olderPages(key);
    return Atom.make((get) => {
      const result: AsyncResult.AsyncResult<ChannelViewState | null, unknown> = get(live);
      const state = result._tag === "Success" ? result.value : null;
      const pages = get(older);
      if (state === null) {
        return {
          state: null,
          messages: [] as ReadonlyArray<ChannelMessage>,
          before: null,
          loadingOlder: false,
          failed: result._tag === "Failure",
        };
      }
      const merged = mergeChannelMessages(state, pages.older);
      return {
        state,
        messages: merged.messages,
        before: merged.before,
        loadingOlder: pages.loading,
        failed: false,
      };
    }).pipe(Atom.withLabel(`environment-data:channels:view:${key}`));
  });
  const viewFor = (environmentId: EnvironmentId, channelId: ChannelId) =>
    view(JSON.stringify([environmentId, channelId]));

  const history = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:channels:history",
    tag: WS_METHODS.channelsHistory,
    scheduler,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.channel.channelId, input.before]),
    },
  });

  return {
    list: listFor,
    listsAcross: (environmentIds: ReadonlyArray<EnvironmentId>) =>
      listsAcross(JSON.stringify(environmentIds)),
    channel: channelFor,
    view: viewFor,
    async loadOlder(
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      channelId: ChannelId,
      read: (input: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly channel: ChannelRef; readonly before: number };
      }) => Promise<AtomCommandResult<ChannelMessagesPage, unknown>>,
    ) {
      const key = JSON.stringify([environmentId, channelId]);
      const current = registry.get(viewFor(environmentId, channelId));
      const pagesAtom = olderPages(key);
      const pages = registry.get(pagesAtom);
      if (current.state === null || current.before === null || pages.loading) return null;
      const before = current.before;
      const held = current.messages;
      registry.set(pagesAtom, { ...pages, loading: true });
      const result = await read({
        environmentId,
        input: { channel: { ownerEnvironmentId: environmentId, channelId }, before },
      });
      const latest = registry.get(pagesAtom);
      if (result._tag === "Failure") {
        registry.set(pagesAtom, { ...latest, loading: false });
        return result;
      }
      const seen = new Set(held.map((message) => message.seq));
      registry.set(pagesAtom, {
        loading: false,
        older: {
          messages: [...result.value.messages.filter((message) => !seen.has(message.seq)), ...held],
          before: result.value.before,
        },
      });
      return result;
    },
    history,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:create",
      tag: WS_METHODS.channelsCreate,
      scheduler,
      concurrency: perEnvironment,
    }),
    post: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:post",
      tag: WS_METHODS.channelsPost,
      scheduler,
      concurrency: perChannel,
    }),
    amend: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:amend",
      tag: WS_METHODS.channelsAmend,
      scheduler,
      concurrency: perChannel,
    }),
    update: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:update",
      tag: WS_METHODS.channelsUpdate,
      scheduler,
      concurrency: perChannel,
    }),
    setMuted: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:set-muted",
      tag: WS_METHODS.channelsSetMuted,
      scheduler,
      concurrency: perChannel,
    }),
    setPinned: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:set-pinned",
      tag: WS_METHODS.channelsSetPinned,
      scheduler,
      concurrency: perChannel,
    }),
    setArchived: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:set-archived",
      tag: WS_METHODS.channelsSetArchived,
      scheduler,
      concurrency: perChannel,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:delete",
      tag: WS_METHODS.channelsDelete,
      scheduler,
      concurrency: perChannel,
    }),
    markRead: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:mark-read",
      tag: WS_METHODS.channelsMarkRead,
      scheduler,
      concurrency: perChannel,
    }),
    inviteMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:invite-member",
      tag: WS_METHODS.channelsInviteMember,
      scheduler,
      concurrency: perChannel,
    }),
    removeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:remove-member",
      tag: WS_METHODS.channelsRemoveMember,
      scheduler,
      concurrency: perChannel,
    }),
    releaseHold: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:release-hold",
      tag: WS_METHODS.channelsReleaseHold,
      scheduler,
      concurrency: perChannel,
    }),
  };
}
