import {
  isUnknownUnionMember,
  ThreadId,
  type ChannelId,
  type ChannelMessageId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import {
  channelMentionPattern,
  channelThreadWatched,
  type ChannelFormerMember,
  type ChannelMember,
  type ChannelMemberRef,
  type ChannelMessage,
  type ChannelMessagesPage,
  type ChannelPin,
  type ChannelReaction,
  type ChannelRef,
  type ChannelShell,
  type ChannelsStreamEvent,
  type ChannelStreamEvent,
} from "@t3tools/contracts/channel";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Stream from "effect/Stream";
import { channelQuotesAsPlainText } from "@t3tools/shared/channelQuotes";
import { foldSearchQuery, rankSearchItems, scoreSearchTerms } from "@t3tools/shared/paletteSearch";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { M } from "gt-i18n";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type ComposerThreadCandidate,
  type ComposerThreadItem,
  matchComposerThreadItems,
} from "../composerThreadItems.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { ThreadOpenLedger } from "./threadSearch.ts";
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

/**
 * The sidebar's channels that match a search, best first: by name, then by description or the
 * owning environment's label. A leading `#` is part of how channels are written, not the name.
 */
export function searchSidebarChannels<S extends ChannelShell>(
  channels: ReadonlyArray<S>,
  query: string,
  environmentLabelOf?: (channel: S) => string | null | undefined,
): ReadonlyArray<S> {
  const normalizedQuery = foldSearchQuery(query.trim().replace(/^#+/, ""));
  if (normalizedQuery.length === 0) return [];
  return rankSearchItems(channels, (channel, options) =>
    scoreSearchTerms(
      normalizedQuery,
      [
        channel.name,
        ...(channel.description ? [channel.description] : []),
        ...(environmentLabelOf?.(channel) ?? []),
      ],
      options,
    ),
  ).map(({ item }) => item);
}

/** Bold in the sidebar. A muted channel is never marked unread; its tags still show a badge. */
export function channelShowsUnread(shell: Pick<ChannelShell, "muted" | "unreadCount">) {
  return !shell.muted && shell.unreadCount > 0;
}

/** What a collapsed channel list shows on its heading: the rows' mention badges summed, and their bold. */
export function channelListAttention(
  shells: ReadonlyArray<Pick<ChannelShell, "muted" | "unreadCount" | "unreadTagCount">>,
) {
  let mentions = 0;
  let unread = false;
  for (const shell of shells) {
    mentions += shell.unreadTagCount;
    unread ||= channelShowsUnread(shell);
  }
  return { mentions, unread };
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
  /** Threads that left, under the titles they had; what they wrote keeps those names. */
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  readonly userLastReadSeq: number;
  /** Null until the stream says; the channel's shell carries it meanwhile. */
  readonly deliveryHeld: boolean | null;
  /** Amendments to messages older than `messages`, laid over pages read with history. */
  readonly amendments: ReadonlyMap<ChannelMessageId, ChannelMessage>;
  /** Reactions on messages older than `messages`, laid over pages read with history. */
  readonly reactions: ReadonlyMap<ChannelMessageId, ReadonlyArray<ChannelReaction>>;
  /** The user's posts a mirror queued for the channel's owner, oldest first. */
  readonly pendingPosts: ReadonlyArray<ChannelMessage>;
  /** Pinned messages, newest pin first, kept current with their amendments and reactions. */
  readonly pins: ReadonlyArray<ChannelPin>;
  /** Roots of replies whose root is older than `messages`, kept current like pins. */
  readonly roots: ReadonlyMap<ChannelMessageId, ChannelMessage>;
}

function updateRoot(
  roots: ReadonlyMap<ChannelMessageId, ChannelMessage>,
  messageId: ChannelMessageId,
  update: (message: ChannelMessage) => ChannelMessage,
) {
  const root = roots.get(messageId);
  if (root === undefined) return roots;
  const next = new Map(roots);
  next.set(messageId, update(root));
  return next;
}

function rootsOf(messages: ReadonlyArray<ChannelMessage> | undefined) {
  return new Map((messages ?? []).map((message) => [message.id, message]));
}

/** `pins` with the pin of `messageId`, if any, changed by `update`. */
function updatePinned(
  pins: ReadonlyArray<ChannelPin>,
  messageId: ChannelMessageId,
  update: (message: ChannelMessage) => ChannelMessage,
) {
  return pins.some((pin) => pin.message.id === messageId)
    ? pins.map((pin) =>
        pin.message.id === messageId ? { ...pin, message: update(pin.message) } : pin,
      )
    : pins;
}

function withReactions(
  message: ChannelMessage,
  reactions: ReadonlyArray<ChannelReaction>,
): ChannelMessage {
  if (reactions.length > 0) return { ...message, reactions };
  const { reactions: _dropped, ...rest } = message;
  return rest;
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
      formerMembers: event.formerMembers ?? [],
      userLastReadSeq: event.userLastReadSeq,
      deliveryHeld: null,
      amendments: state?.amendments ?? new Map(),
      reactions: state?.reactions ?? new Map(),
      pendingPosts: event.pendingPosts ?? [],
      pins: event.pins ?? [],
      roots: rootsOf(event.roots),
    };
  }
  if (state === null) return state;
  switch (event.type) {
    case "message.posted": {
      const root = event.root;
      const held =
        root === undefined ||
        state.roots.has(root.id) ||
        state.messages.some((message) => message.id === root.id);
      return {
        ...state,
        messages: insertMessage(state.messages, event.message),
        pendingPosts: state.pendingPosts.filter((pending) => pending.id !== event.message.id),
        roots: held ? state.roots : new Map(state.roots).set(root.id, root),
      };
    }
    case "message.amended": {
      const pins = updatePinned(state.pins, event.message.id, () => event.message);
      const roots = updateRoot(state.roots, event.message.id, () => event.message);
      const index = state.messages.findIndex((message) => message.id === event.message.id);
      if (index >= 0) {
        const messages = [...state.messages];
        messages[index] = event.message;
        return { ...state, messages, pins, roots };
      }
      const amendments = new Map(state.amendments);
      amendments.set(event.message.id, event.message);
      const reactions = new Map(state.reactions);
      reactions.delete(event.message.id);
      return { ...state, amendments, reactions, pins, roots };
    }
    case "reactions.changed": {
      const pins = updatePinned(state.pins, event.messageId, (message) =>
        withReactions(message, event.reactions),
      );
      const roots = updateRoot(state.roots, event.messageId, (message) =>
        withReactions(message, event.reactions),
      );
      const index = state.messages.findIndex((message) => message.id === event.messageId);
      if (index >= 0) {
        const messages = [...state.messages];
        messages[index] = withReactions(state.messages[index]!, event.reactions);
        return { ...state, messages, pins, roots };
      }
      const reactions = new Map(state.reactions);
      reactions.set(event.messageId, event.reactions);
      return { ...state, reactions, pins, roots };
    }
    case "pins.changed":
      return { ...state, pins: event.pins };
    case "pendingPosts.changed": {
      const posted = new Set(state.messages.map((message) => message.id));
      return {
        ...state,
        pendingPosts: event.pendingPosts.filter((pending) => !posted.has(pending.id)),
      };
    }
    case "member.changed": {
      const key = channelMemberKey(event.member);
      const index = state.members.findIndex((member) => channelMemberKey(member) === key);
      const members = [...state.members];
      if (index < 0) members.push(event.member);
      else members[index] = event.member;
      return {
        ...state,
        members,
        formerMembers: state.formerMembers.filter((former) => channelMemberKey(former) !== key),
      };
    }
    case "member.removed": {
      const key = channelMemberKey(event.member);
      const formerMembers = state.formerMembers.filter(
        (former) => channelMemberKey(former) !== key,
      );
      return {
        ...state,
        members: state.members.filter((member) => channelMemberKey(member) !== key),
        formerMembers:
          event.former === undefined ? formerMembers : [...formerMembers, event.former],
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
  /** Roots of their replies that the pages do not hold. */
  readonly roots?: ReadonlyMap<ChannelMessageId, ChannelMessage>;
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
    return { messages: live.messages, before: live.before, roots: live.roots };
  }
  const current = (message: ChannelMessage) => {
    const amended = live.amendments.get(message.id) ?? message;
    const reactions = live.reactions.get(message.id);
    return reactions === undefined ? amended : withReactions(amended, reactions);
  };
  const earlier = older.messages.filter((message) => message.seq < first.seq).map(current);
  const held = new Set(earlier.map((message) => message.id));
  const roots = new Map(live.roots);
  for (const [id, root] of older.roots ?? []) {
    if (!roots.has(id)) roots.set(id, current(root));
  }
  for (const id of held) roots.delete(id);
  return { messages: [...earlier, ...live.messages], before: older.before, roots };
}

/** Each held thread by its root's id: the root when held, then its replies, oldest first. */
function channelThreads(
  messages: ReadonlyArray<ChannelMessage>,
): ReadonlyMap<ChannelMessageId, ReadonlyArray<ChannelMessage>> {
  const threads = new Map<ChannelMessageId, Array<ChannelMessage>>();
  for (const message of messages) {
    if (message.replyTo !== undefined) threads.set(message.replyTo.id, []);
  }
  for (const message of messages) {
    threads.get(message.replyTo?.id ?? message.id)?.push(message);
  }
  return threads;
}

/**
 * A row of a channel's list. Replies sit under their root, collapsed behind its `thread` summary
 * unless expanded; where a reply was posted after other messages, a `trace` marks it in time.
 * A reply whose root is not loaded is a `message` row that names the root it answers.
 */
export type ChannelTimelineRow =
  | {
      readonly kind: "message";
      readonly key: string;
      readonly message: ChannelMessage;
      /** For a reply shown alone: its root when known, else null. */
      readonly answers?: ChannelMessage | null;
    }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly root: ChannelMessage;
      readonly replies: ReadonlyArray<ChannelMessage>;
      readonly expanded: boolean;
    }
  | {
      readonly kind: "reply";
      readonly key: string;
      readonly message: ChannelMessage;
      readonly root: ChannelMessage;
      readonly last: boolean;
    }
  | {
      readonly kind: "trace";
      readonly key: string;
      readonly root: ChannelMessage;
      /** Consecutive replies to the same root, oldest first. */
      readonly replies: ReadonlyArray<ChannelMessage>;
    };

/**
 * The rows of a channel's list, `messages` oldest first and `pending` after them. A reply gets a
 * trace at its own time only when another message came between its root and it, so a short
 * exchange right under its root does not repeat itself.
 */
export function channelTimeline(input: {
  readonly messages: ReadonlyArray<ChannelMessage>;
  readonly pending: ReadonlyArray<ChannelMessage>;
  readonly roots: ReadonlyMap<ChannelMessageId, ChannelMessage>;
  readonly expanded: ReadonlySet<ChannelMessageId>;
}): ReadonlyArray<ChannelTimelineRow> {
  const held = new Map(input.messages.map((message) => [message.id, message]));
  const threads = channelThreads(input.messages);
  const rows: Array<ChannelTimelineRow> = [];
  let lastTopSeq = -1;
  const alone = (message: ChannelMessage) => {
    const answers =
      message.replyTo === undefined
        ? undefined
        : (held.get(message.replyTo.id) ?? input.roots.get(message.replyTo.id) ?? null);
    rows.push({
      kind: "message",
      key: message.id,
      message,
      ...(answers === undefined ? {} : { answers }),
    });
  };
  for (const message of input.messages) {
    const rootId = message.replyTo?.id;
    const root = rootId === undefined ? undefined : held.get(rootId);
    if (rootId !== undefined && root === undefined) {
      alone(message);
      lastTopSeq = message.seq;
      continue;
    }
    if (root !== undefined) {
      if (lastTopSeq <= root.seq) continue;
      const previous = rows.at(-1);
      if (previous?.kind === "trace" && previous.root.id === root.id) {
        rows[rows.length - 1] = { ...previous, replies: [...previous.replies, message] };
      } else {
        rows.push({ kind: "trace", key: `trace:${message.id}`, root, replies: [message] });
      }
      continue;
    }
    alone(message);
    lastTopSeq = message.seq;
    const replies = (threads.get(message.id) ?? []).filter((held) => held !== message);
    if (replies.length === 0) continue;
    const expanded = input.expanded.has(message.id);
    rows.push({ kind: "thread", key: `thread:${message.id}`, root: message, replies, expanded });
    if (!expanded) continue;
    replies.forEach((reply, index) =>
      rows.push({
        kind: "reply",
        key: reply.id,
        message: reply,
        root: message,
        last: index === replies.length - 1,
      }),
    );
  }
  for (const message of input.pending) {
    if (!held.has(message.id)) alone(message);
  }
  return rows;
}

/**
 * What a message shows: its current text (the amendment once amended), when it was last edited,
 * and whether an empty amendment withdrew it. The original text stays in the message unshown.
 */
export function channelMessageDisplay(message: Pick<ChannelMessage, "text" | "amendment">): {
  readonly text: string;
  readonly editedAt: string | null;
  readonly withdrawn: boolean;
} {
  const amendment = message.amendment;
  if (amendment === undefined) return { text: message.text, editedAt: null, withdrawn: false };
  return {
    text: amendment.text,
    editedAt: amendment.amendedAt,
    withdrawn: amendment.text === "",
  };
}

export function messageTagsUser(message: Pick<ChannelMessage, "tags">) {
  return message.tags.some((tag) => tag.kind === "user");
}

/**
 * A thread's name in a channel: its title as a member, else the title it left with; null when the
 * channel never knew it. Without `environmentId` (a mention token) the thread id alone matches.
 */
export function channelMemberTitle(
  state: Pick<ChannelViewState, "members" | "formerMembers">,
  ref: { readonly environmentId?: EnvironmentId; readonly threadId: ThreadId },
): string | null {
  const matches = (candidate: ChannelMemberRef) =>
    candidate.threadId === ref.threadId &&
    (ref.environmentId === undefined || candidate.environmentId === ref.environmentId);
  return state.members.find(matches)?.title ?? state.formerMembers.find(matches)?.title ?? null;
}

/** Whether the user is among a reaction's reactors. */
export function reactionByUser(reaction: Pick<ChannelReaction, "by">) {
  return reaction.by.some((reactor) => reactor.kind === "user");
}

/**
 * Each agent's read marker sits on the last shown message it has read, keyed by that message's
 * seq. A marker above the first shown message has no row to sit on and is left out. Replies in a
 * thread the agent does not follow are never sent to it, so its marker passes over them.
 */
export function channelReadMarkers(
  messages: ReadonlyArray<ChannelMessage>,
  members: ReadonlyArray<ChannelMember>,
): ReadonlyMap<number, ReadonlyArray<ChannelMember>> {
  const markers = new Map<number, Array<ChannelMember>>();
  const first = messages[0];
  if (first === undefined) return markers;
  const threads = channelThreads(messages);
  for (const member of members) {
    if (member.lastReadSeq < first.seq) continue;
    const isMember = (participant: ChannelMessage["author"]) =>
      !isUnknownUnionMember(participant) &&
      participant.kind === "agent" &&
      participant.environmentId === member.environmentId &&
      participant.threadId === member.threadId;
    let seq: number | null = null;
    for (const message of messages) {
      if (message.seq > member.lastReadSeq) break;
      if (message.replyTo !== undefined) {
        const thread = threads.get(message.replyTo.id) ?? [];
        const upTo = thread.filter((held) => held.seq <= message.seq);
        if (!channelThreadWatched(upTo, isMember)) continue;
      }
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
  // Dots and slashes let the query name a file as well as a member.
  const match = /(^|\s)@([\p{L}\p{N}_./-]*)$/u.exec(before);
  if (match === null) return null;
  return { start: caret - match[2]!.length - 1, query: match[2]!.toLowerCase() };
}

export type ChannelMentionTarget =
  | { readonly kind: "user" }
  | { readonly kind: "channel" }
  | { readonly kind: "here" }
  | { readonly kind: "thread"; readonly threadId: ThreadId };

export type ChannelTextSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "mention";
      readonly target: ChannelMentionTarget;
      /** Written inside a Markdown link's text, where it cannot become a link of its own. */
      readonly inLink: boolean;
    };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The ranges of `text` Markdown shows as code: fenced blocks (to the end when unclosed) and
 * inline code spans, which end at a blank line.
 */
function markdownCodeRanges(text: string): ReadonlyArray<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  const prose: Array<readonly [number, number]> = [];
  let fence: { readonly char: string; readonly length: number; readonly start: number } | null =
    null;
  let proseStart = 0;
  let at = 0;
  while (at <= text.length) {
    const newline = text.indexOf("\n", at);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(at, end);
    if (fence === null) {
      const open = FENCE_OPEN.exec(line);
      if (open !== null && !(open[1]![0] === "`" && line.slice(open[0].length).includes("`"))) {
        if (at > proseStart) prose.push([proseStart, at]);
        fence = { char: open[1]![0]!, length: open[1]!.length, start: at };
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        ranges.push([fence.start, end]);
        fence = null;
        proseStart = end;
      }
    }
    if (newline === -1) break;
    at = newline + 1;
  }
  if (fence !== null) ranges.push([fence.start, text.length]);
  else if (proseStart < text.length) prose.push([proseStart, text.length]);

  for (const [start, end] of prose) {
    let index = start;
    while (index < end) {
      const char = text[index];
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char !== "`") {
        index += 1;
        continue;
      }
      let run = 1;
      while (text[index + run] === "`") run += 1;
      const paragraphEnd = /\n[ \t]*\n/.exec(text.slice(index, end));
      const limit = paragraphEnd === null ? end : index + paragraphEnd.index;
      let close = -1;
      for (let search = index + run; search < limit;) {
        if (text[search] !== "`") {
          search += 1;
          continue;
        }
        let length = 1;
        while (text[search + length] === "`") length += 1;
        if (length === run) {
          close = search;
          break;
        }
        search += length;
      }
      if (close === -1) {
        index += run;
        continue;
      }
      ranges.push([index, close + run]);
      index = close + run;
    }
  }
  return ranges.sort((left, right) => left[0] - right[0]);
}

/**
 * A message's text as plain runs and the mention tokens between them. Code is left as the author
 * wrote it, tokens included; a token inside a link's text is marked, since it cannot be a link.
 */
export function splitChannelMentions(text: string): ReadonlyArray<ChannelTextSegment> {
  const code = markdownCodeRanges(text);
  const inCode = (index: number) => code.some(([start, end]) => index >= start && index < end);
  const linkTexts = [...text.matchAll(/\[[^[\]]*\]\(/g)]
    .filter((match) => !inCode(match.index))
    .map((match) => [match.index, match.index + match[0].length] as const);
  const segments: Array<ChannelTextSegment> = [];
  let at = 0;
  for (const match of text.matchAll(channelMentionPattern())) {
    if (inCode(match.index)) continue;
    if (match.index > at) segments.push({ kind: "text", text: text.slice(at, match.index) });
    const target = match[1]!;
    segments.push({
      kind: "mention",
      target:
        target === "user" || target === "channel" || target === "here"
          ? { kind: target }
          : { kind: "thread", threadId: ThreadId.make(target) },
      inLink: linkTexts.some(([start, end]) => match.index > start && match.index < end),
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
 * A message's first line as plain text, for a one-line preview such as the pinned bar: mentions
 * read as `nameOf` names them and the commonest Markdown marks are dropped.
 */
export function channelMessagePreview(
  text: string,
  nameOf: (target: ChannelMentionTarget) => string,
): string {
  const plain = splitChannelMentions(channelQuotesAsPlainText(text))
    .map((segment) => (segment.kind === "text" ? segment.text : nameOf(segment.target)))
    .join("");
  const line = plain.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  return line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/, "")
    .replace(/(\*\*|__|`)/g, "")
    .trim();
}

/** The context kind of a mention, as a chip in the composer and a link in rendered messages. */
export const CHANNEL_MENTION_CONTEXT_KIND = "channel-mention";

/** A mention as the composer holds it: an atomic chip whose id names the token it sends. */
export function channelMentionChip(token: string, label: string) {
  const contextId = toComposerContextId(`${CHANNEL_MENTION_CONTEXT_KIND}:${token}`);
  return {
    contextId,
    token,
    markdown: formatComposerContextReference({
      kind: CHANNEL_MENTION_CONTEXT_KIND,
      contextId,
      label,
    }),
  };
}

/** `name` written as a whole word, outside a longer name, a token or a chip's label. */
function writtenName(name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_<\\[])${escaped}(?![\\p{L}\\p{N}_-])`, "u");
}

interface ChannelDraftReference {
  readonly name: string;
  readonly threadId: ThreadId;
}

/**
 * What a channel draft knows beyond its text: the tokens its mention chips send, and threads that
 * are not members, written as plain references that tag nobody.
 */
export interface ChannelDraftMentions {
  readonly tokens: ReadonlyArray<{ readonly contextId: string; readonly token: string }>;
  readonly references: ReadonlyArray<ChannelDraftReference>;
  /** Threads whose invite the user turned down in this draft. */
  readonly dismissed: ReadonlyArray<ThreadId>;
}

export const EMPTY_CHANNEL_DRAFT_MENTIONS: ChannelDraftMentions = {
  tokens: [],
  references: [],
  dismissed: [],
};

export function withChannelMentionChip(
  draft: ChannelDraftMentions,
  chip: { readonly contextId: string; readonly token: string },
): ChannelDraftMentions {
  return draft.tokens.some((entry) => entry.contextId === chip.contextId)
    ? draft
    : { ...draft, tokens: [...draft.tokens, { contextId: chip.contextId, token: chip.token }] };
}

/** The text to post: each mention chip becomes its token, a chip this draft cannot name its label. */
export function channelDraftMessage(text: string, draft: ChannelDraftMentions): string {
  return replaceComposerContextReferences(text, (reference) =>
    reference.kind === CHANNEL_MENTION_CONTEXT_KIND
      ? (draft.tokens.find((entry) => entry.contextId === reference.contextId)?.token ??
        reference.label)
      : reference.source,
  );
}

/**
 * A posted message's text as a draft again, to edit it: each mention token becomes its chip, so
 * `channelDraftMessage` gives the same text back. Tokens in code or a link's text stay as written.
 */
export function channelDraftFromMessage(
  text: string,
  labelOf: (target: ChannelMentionTarget) => string,
): { readonly text: string; readonly mentions: ChannelDraftMentions } {
  let mentions = EMPTY_CHANNEL_DRAFT_MENTIONS;
  let draft = "";
  for (const segment of splitChannelMentions(text)) {
    if (segment.kind === "text") {
      draft += segment.text;
      continue;
    }
    const token = `<@${segment.target.kind === "thread" ? segment.target.threadId : segment.target.kind}>`;
    if (segment.inLink) {
      draft += token;
      continue;
    }
    const chip = channelMentionChip(token, labelOf(segment.target));
    mentions = withChannelMentionChip(mentions, chip);
    draft += chip.markdown;
  }
  return { text: draft, mentions };
}

/** The latest reference still written in `text` whose invite the user has not turned down. */
export function channelInvitePrompt(
  draft: ChannelDraftMentions,
  text: string,
): ChannelDraftReference | null {
  return (
    draft.references.findLast(
      (reference) =>
        !draft.dismissed.includes(reference.threadId) && writtenName(reference.name).test(text),
    ) ?? null
  );
}

/**
 * After `threadId` joined: its first written reference becomes a mention chip, so sending tags it,
 * and its references are forgotten.
 */
export function inviteChannelReference(
  draft: ChannelDraftMentions,
  text: string,
  threadId: ThreadId,
): { readonly draft: ChannelDraftMentions; readonly text: string } {
  const reference = draft.references.find((entry) => entry.threadId === threadId);
  const forgotten = {
    ...draft,
    references: draft.references.filter((entry) => entry.threadId !== threadId),
  };
  if (reference === undefined) return { draft: forgotten, text };
  const chip = channelMentionChip(`<@${threadId}>`, reference.name);
  const next = text.replace(writtenName(reference.name), () => chip.markdown);
  return next === text
    ? { draft: forgotten, text }
    : { draft: withChannelMentionChip(forgotten, chip), text: next };
}

/**
 * Threads of the channel's environment that are not members, for the `@` menu below the members:
 * the composer's own thread matches, or the most recent ones before anything is typed.
 */
export function channelInviteCandidates(
  input: {
    readonly shells: ReadonlyArray<ComposerThreadCandidate>;
    readonly environmentId: EnvironmentId;
    readonly members: ReadonlyArray<ChannelMemberRef>;
    readonly query: string;
    readonly now: number;
    readonly threadOpens: ThreadOpenLedger;
  },
  resolve?: M,
): ReadonlyArray<ComposerThreadItem> {
  const memberKeys = new Set(input.members.map(channelMemberKey));
  return matchComposerThreadItems(
    {
      shells: input.shells.filter(
        (shell) =>
          !memberKeys.has(
            channelMemberKey({ environmentId: shell.environmentId, threadId: shell.id }),
          ),
      ),
      environmentId: input.environmentId,
      linkedEnvironments: new Map(),
      excludeThreadId: null,
      query: input.query,
      now: input.now,
      threadOpens: input.threadOpens,
      recentWhenEmpty: true,
    },
    resolve,
  );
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
          pendingPosts: [] as ReadonlyArray<ChannelMessage>,
          roots: new Map() as ReadonlyMap<ChannelMessageId, ChannelMessage>,
          before: null,
          loadingOlder: false,
          failed: result._tag === "Failure",
        };
      }
      const merged = mergeChannelMessages(state, pages.older);
      return {
        state,
        messages: merged.messages,
        pendingPosts: state.pendingPosts,
        roots: merged.roots ?? state.roots,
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
      const roots = new Map(current.roots);
      for (const root of result.value.roots ?? []) roots.set(root.id, root);
      registry.set(pagesAtom, {
        loading: false,
        older: {
          messages: [...result.value.messages.filter((message) => !seen.has(message.seq)), ...held],
          before: result.value.before,
          roots,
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
    react: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:react",
      tag: WS_METHODS.channelsReact,
      scheduler,
      concurrency: perChannel,
    }),
    pinMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:pin-message",
      tag: WS_METHODS.channelsPinMessage,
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
    markUnread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:channels:mark-unread",
      tag: WS_METHODS.channelsMarkUnread,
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
