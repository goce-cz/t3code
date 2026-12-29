import {
  type ChannelId,
  CommandId,
  MessageId,
  UnknownUnionMember,
} from "@t3tools/contracts/baseSchemas";
import type {
  ChannelMember,
  ChannelMemberRef,
  ChannelMessage,
  ChannelParticipant,
} from "@t3tools/contracts/channel";
import {
  type ChatAttachment,
  getProviderAttachmentLimitError,
} from "@t3tools/contracts/chatAttachment";
import {
  type OrchestrationV2ChannelDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  monitorHoldsWakeCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  type ChannelQuote,
  channelQuotesAsPlainText,
  replaceChannelQuotes,
} from "@t3tools/shared/channelQuotes";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { CHANNEL_MEMBER_GUIDANCE } from "./channelGuidance.ts";
import {
  channelRecipient,
  channelReplyAnnotation,
  channelTextFor,
  isChannelMember,
} from "./channelMentions.ts";
import * as Channels from "./ChannelService.ts";

/** Keeps a delivery well under the provider's per-turn input limit; the rest waits a round. */
const DELIVERY_TEXT_BUDGET = 60_000;
/** What a new watcher is shown of a thread's earlier replies, like an invite's earlier messages. */
const THREAD_CONTEXT_REPLIES = 10;
const THREAD_CONTEXT_CHARS = 20_000;

/**
 * Whether the member's thread is busy with work, as the sidebar's Working section shows it: a
 * live run, or background work that holds its completion. A thread that waits on the user is
 * not working, so it receives its batch.
 */
function memberThreadIsWorking(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "pendingRuntimeRequest"
    | "activityRunStatus"
    | "status"
    | "pendingBackgroundTasks"
    | "latestRunBackgroundWake"
  >,
): boolean {
  if (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.blocking !== false) {
    return false;
  }
  if (shell.activityRunStatus != null || shell.status === "queued") return true;
  const tasks = shell.pendingBackgroundTasks ?? [];
  return (
    backgroundWorkHoldsCompletion(tasks) ||
    tasks.some(isPullRequestWatchTask) ||
    monitorHoldsWakeCompletion(shell)
  );
}

/**
 * Untagged messages wait while the thread works, and also while it is settled: a thread the user
 * filed away is woken by a tag, not by channel chatter. It gets the rest with that tag or after
 * its next piece of work.
 */
function memberHoldsUntagged(
  shell: Parameters<typeof memberThreadIsWorking>[0] &
    Pick<OrchestrationV2ThreadShell, "settledOverride">,
): boolean {
  return memberThreadIsWorking(shell) || shell.settledOverride === "settled";
}

/** How a delivery names a participant: `the user`, `you`, or a member's title and mention token. */
const nameOf = (
  participant: ChannelParticipant | UnknownUnionMember,
  reader: ChannelMemberRef,
  members: ReadonlyArray<Pick<ChannelMember, "threadId" | "title">>,
) => {
  if (participant instanceof UnknownUnionMember) return participant.value;
  if (participant.kind === "user") return "the user";
  if (isChannelMember(participant, reader)) return "you";
  const title = members.find((candidate) => candidate.threadId === participant.threadId)?.title;
  return title === undefined
    ? `<@${participant.threadId}>`
    : `${JSON.stringify(title)} <@${participant.threadId}>`;
};

/** A message's author as a delivery names it; an outside app's post reads `the user (via …)`. */
const authorOf = (
  message: ChannelMessage,
  reader: ChannelMemberRef,
  members: ReadonlyArray<Pick<ChannelMember, "threadId" | "title">>,
) => {
  const name = nameOf(message.author, reader, members);
  return message.via === undefined ? name : `${name} (via ${message.via})`;
};

/** Attachments the message carries for a reader: none once withdrawn. */
const attachmentsOf = (message: ChannelMessage): ReadonlyArray<ChatAttachment> =>
  message.amendment?.text === "" ? [] : (message.attachments ?? []);

/** The files that travel with a delivery: those this environment holds (or received). */
const deliveredAttachments = (message: ChannelMessage) =>
  message.attachmentsElsewhere === undefined ? attachmentsOf(message) : [];

/** Names the message's files; `delivered` when they come with this delivery. */
function attachmentsLine(message: ChannelMessage, delivered: boolean): string | null {
  const attachments = attachmentsOf(message);
  if (attachments.length === 0) return null;
  const names = attachments.map((attachment) => JSON.stringify(attachment.name)).join(", ");
  if (message.attachmentsElsewhere !== undefined) {
    return `Attached on another environment, not available here: ${names}.`;
  }
  return delivered ? `Attached (with this message): ${names}.` : `Attached: ${names}.`;
}

/**
 * A thread as a member that starts watching it with a delivery is shown it first: the root unless
 * this delivery brings it anyway, and the most recent earlier replies that fit.
 */
export interface ThreadContext {
  readonly root: ChannelMessage | undefined;
  readonly rootSeq: number;
  readonly replies: ReadonlyArray<ChannelMessage>;
  /** Earlier replies left out for the budget. */
  readonly omitted: number;
}

export interface DeliveredChannel {
  readonly pending: Channels.PendingChannelDelivery;
  /** Messages by others to show, oldest first. */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** By message id: the thread so far, shown before a reply that makes the member a watcher. */
  readonly context?: ReadonlyMap<string, ThreadContext> | undefined;
  readonly throughSeq: number;
  readonly invite: boolean;
  /** Reactions by others on the member's own messages, oldest first. */
  readonly reactions: ReadonlyArray<Channels.PendingReaction>;
  /** The newest of them, when there are any. */
  readonly reactionsThrough?: number | undefined;
}

const REACTION_PREVIEW_CHARS = 80;

/** One reaction as its author reads it: who, which, and on which of its messages. */
function reactionLine(
  reaction: Channels.PendingReaction,
  reader: ChannelMemberRef,
  members: ReadonlyArray<Pick<ChannelMember, "threadId" | "title">>,
): string {
  const text = channelQuotesAsPlainText(reaction.messageText).replace(/\s+/g, " ").trim();
  const preview =
    text.length > REACTION_PREVIEW_CHARS
      ? `${text.slice(0, REACTION_PREVIEW_CHARS).trimEnd()}…`
      : text;
  return `${nameOf(reaction.reactor, reader, members)} reacted ${reaction.kind} to your message (${reaction.messageId}): ${JSON.stringify(preview)}`;
}

const MEMBERS_SHOWN = 12;

/** Who else is in the channel, with the tokens that mention them. */
export function channelMembersLine(
  reader: ChannelMemberRef,
  members: ReadonlyArray<Pick<ChannelMember, "threadId" | "title">>,
): string {
  const others = members.filter((candidate) => candidate.threadId !== reader.threadId);
  if (others.length === 0) return "Members: the user and you.";
  const shown = others
    .slice(0, MEMBERS_SHOWN - 2)
    .map((other) => `${JSON.stringify(other.title)} <@${other.threadId}>`);
  const hidden = others.length - shown.length;
  const rest = hidden > 0 ? `, and ${hidden} more (${others.length + 2} members)` : "";
  return `Members: the user, you, ${shown.join(", ")}${rest}.`;
}

/** The thread's root among `threads`, when this environment holds it. */
const rootIn = (
  threads: ReadonlyMap<string, ReadonlyArray<ChannelMessage>>,
  message: ChannelMessage,
) => {
  const first = message.replyTo === undefined ? undefined : threads.get(message.replyTo.id)?.[0];
  return first?.replyTo === undefined ? first : undefined;
};

const indent = (text: string) => text.replaceAll("\n", "\n  ");

/** A quoted message's author, named as delivery lines name authors; the quote's name otherwise. */
function quoteAuthorOf(
  quote: ChannelQuote,
  reader: ChannelMemberRef,
  members: ReadonlyArray<Pick<ChannelMember, "threadId" | "title">>,
): string {
  const author = quote.author;
  if (author === null) return JSON.stringify(quote.name);
  if (author.kind === "user") return "the user";
  if (author.threadId === reader.threadId) return "you";
  const title = members.find((member) => member.threadId === author.threadId)?.title ?? quote.name;
  return `${JSON.stringify(title)} <@${author.threadId}>`;
}

/**
 * One message as a delivery shows it: `[seq] author ↳ reply to …: text`. `threads` holds the
 * replies' threads by root id; `delivered` when its files come with it.
 */
export function channelMessageLine(
  reader: ChannelMemberRef,
  message: ChannelMessage,
  channel: {
    readonly threads: ReadonlyMap<string, ReadonlyArray<ChannelMessage>>;
    readonly named: ReadonlyArray<Pick<ChannelMember, "threadId" | "title">>;
  },
  delivered: boolean,
): string {
  const text =
    message.amendment === undefined
      ? message.text
      : message.amendment.text === ""
        ? "(withdrawn)"
        : `(amended) ${message.amendment.text}`;
  const quoted = replaceChannelQuotes(
    text,
    (quote) =>
      `> [${quote.seq}] ${quoteAuthorOf(quote, reader, channel.named)}: ${JSON.stringify(quote.text)}`,
  );
  const attached = attachmentsLine(message, delivered);
  const body = attached === null ? quoted : quoted === "" ? attached : `${quoted}\n${attached}`;
  const reply = channelReplyAnnotation(message, rootIn(channel.threads, message), reader);
  return `[${message.seq}] ${authorOf(message, reader, channel.named)}${reply}: ${indent(channelTextFor(body, reader))}`;
}

/** The model-facing text of one delivery. */
export function channelDeliveryText(
  member: ChannelMemberRef,
  channels: ReadonlyArray<DeliveredChannel>,
  truncated: boolean,
): string {
  const sections = channels.map(({ pending, messages, invite, reactions, context }) => {
    const lines = [
      `#${pending.name} (${pending.channel.channelId})`,
      channelMembersLine(member, pending.members),
    ];
    // Former members are not listed, but what they wrote keeps their names.
    const named = [...pending.members, ...pending.formerMembers];
    const line = (message: ChannelMessage, delivered: boolean) =>
      channelMessageLine(member, message, { threads: pending.threads, named }, delivered);
    const delivered = (message: ChannelMessage) => {
      const thread = context?.get(message.id);
      if (thread === undefined) return [line(message, true)];
      return [
        `You now follow the thread of [${thread.rootSeq}]: only its followers receive its replies. The thread so far, as earlier context:`,
        ...(thread.root === undefined ? [] : [line(thread.root, false)]),
        ...(thread.omitted > 0
          ? [
              `(${thread.omitted} earlier ${thread.omitted === 1 ? "reply" : "replies"} left out; t3_channel_read with \`thread: ${thread.rootSeq}\` shows them.)`,
            ]
          : []),
        ...thread.replies.map((reply) => line(reply, false)),
        "New:",
        line(message, true),
      ];
    };
    if (invite && pending.invitedBy !== null) {
      const by = nameOf(pending.invitedBy, member, named);
      lines.push(`${by === "the user" ? "The user" : by} invited you to this channel.`);
      if (pending.description.trim() !== "") {
        lines.push(`Topic: ${indent(pending.description.trim())}`);
      }
      // Context only: these were posted before the member joined and wake nothing.
      const { earlier, earlierCount } = pending;
      if (earlierCount > 0 && earlier.length === 0) {
        lines.push(
          `This environment has not received the channel's ${earlierCount} earlier messages yet; read them later with t3_channel_read.`,
        );
      } else if (earlier.length > 0) {
        lines.push(
          earlier.length < earlierCount
            ? `Earlier messages (last ${earlier.length} of ${earlierCount}; older ones with t3_channel_read):`
            : "Earlier messages:",
          ...earlier.map((message) => line(message, false)),
        );
        if (messages.length > 0) lines.push("Since you joined:");
      }
    }
    lines.push(...messages.flatMap(delivered));
    lines.push(...reactions.map((reaction) => reactionLine(reaction, member, named)));
    return lines.join("\n");
  });
  return [
    "T3 Code channels: new messages from your channels. Reply in the channel if a message is for you; your thread is not visible there.",
    ...sections,
    ...(truncated ? ["More unread messages wait; read them with t3_channel_read."] : []),
    `Post with t3_channel_post; read a channel with t3_channel_read. End this turn without writing anything in your thread.\n${CHANNEL_MEMBER_GUIDANCE}`,
  ].join("\n\n");
}

/**
 * What a member that starts watching a thread with `message` is shown of it before: the root unless
 * this delivery brings it (posted after the marker), then the most recent earlier replies that fit.
 */
function threadContext(
  thread: ReadonlyArray<ChannelMessage>,
  message: ChannelMessage,
  lastReadSeq: number,
): { readonly context: ThreadContext | undefined; readonly chars: number } {
  const first = thread[0];
  const root =
    first !== undefined && first.replyTo === undefined && first.seq <= lastReadSeq
      ? first
      : undefined;
  const earlier = thread.filter(
    (reply) =>
      reply.replyTo !== undefined && reply.seq < message.seq && reply.amendment?.text !== "",
  );
  const sizeOf = (shown: ChannelMessage) => (shown.amendment?.text ?? shown.text).length + 200;
  let chars = root === undefined ? 0 : sizeOf(root);
  const replies: Array<ChannelMessage> = [];
  for (const reply of earlier.toReversed()) {
    if (replies.length >= THREAD_CONTEXT_REPLIES || chars + sizeOf(reply) > THREAD_CONTEXT_CHARS) {
      break;
    }
    chars += sizeOf(reply);
    replies.unshift(reply);
  }
  if (root === undefined && earlier.length === 0) return { context: undefined, chars: 0 };
  return {
    context: {
      root,
      rootSeq: message.replyTo?.seq ?? 0,
      replies,
      omitted: earlier.length - replies.length,
    },
    chars,
  };
}

/**
 * What a member receives now; channels in the result moved, those absent did not. `holding` is
 * whether untagged messages wait (working or settled). Reactions on the member's own messages
 * never steer a running turn, and wake it otherwise, settled or not.
 */
function planChannelDelivery(
  member: ChannelMemberRef,
  pending: ReadonlyArray<Channels.PendingChannelDelivery>,
  state: {
    readonly holding: boolean;
    readonly working: boolean;
    readonly settled: boolean;
    readonly nowMs: number;
  },
): {
  readonly channels: ReadonlyArray<DeliveredChannel>;
  readonly truncated: boolean;
  /** A message waits for its files until then (epoch ms); check again at the latest then. */
  readonly waitUntil?: number | undefined;
} {
  const { settled } = state;
  const channels: Array<DeliveredChannel> = [];
  let used = 0;
  const attached: Array<ChatAttachment> = [];
  let truncated = false;
  let waitUntil: number | undefined;
  for (const entry of pending) {
    if (truncated) break;
    if (entry.deliveryHeld) continue;
    const invite = entry.invitedBy !== null;
    if (invite) {
      for (const message of entry.earlier)
        used += (message.amendment?.text ?? message.text).length + 200;
    }
    const reactions = state.working ? [] : entry.reactions;
    used += reactions.length * 200;
    // A channel owned elsewhere leaves `<@here>` for this environment to resolve: it tags every
    // member here that is not settled. A reply goes only to the thread's watchers; the others pass
    // over it unsent.
    const { tagsMember, threadOf, watchedBefore, forMember } = channelRecipient(
      member,
      entry.threads,
      !settled && entry.channel.ownerEnvironmentId !== member.environmentId,
    );
    // A tag is delivered at once with the context before it, and so is a watched reply when the
    // member is not working (settled or not); the rest waits until work ends. A reaction that
    // wakes the member brings the rest along.
    const wakes = (message: ChannelMessage) =>
      tagsMember(message) ||
      (!state.working && message.replyTo !== undefined && forMember(message));
    const lastWake =
      state.holding && reactions.length === 0
        ? entry.messages.findLastIndex(wakes)
        : entry.messages.length - 1;
    const messages: Array<ChannelMessage> = [];
    const context = new Map<string, ThreadContext>();
    let throughSeq = entry.lastReadSeq;
    let waiting = false;
    let index = 0;
    for (; index < entry.messages.length; index++) {
      const message = entry.messages[index]!;
      // The member's own messages and replies it does not watch move its marker past them, even
      // while the rest waits, so the marker never stalls on what it will never be sent.
      if (!forMember(message)) {
        throughSeq = message.seq;
        continue;
      }
      if (index > lastWake) break;
      // Files on their way hold the message, and what follows it, for a short while.
      const filesDue = entry.awaitingFiles.get(message.id);
      if (filesDue !== undefined && filesDue > state.nowMs) {
        waitUntil = Math.min(waitUntil ?? filesDue, filesDue);
        waiting = true;
        break;
      }
      const thread = threadOf(message);
      const starts =
        thread === undefined || watchedBefore(thread, message.seq)
          ? undefined
          : threadContext(thread, message, entry.lastReadSeq);
      const size = (message.amendment?.text ?? message.text).length + 200 + (starts?.chars ?? 0);
      const files = deliveredAttachments(message);
      // A provider turn takes so many files; the rest wait for the next delivery.
      const overLimits =
        files.length > 0 &&
        attached.length > 0 &&
        getProviderAttachmentLimitError([...attached, ...files]) !== undefined;
      if ((used + size > DELIVERY_TEXT_BUDGET || overLimits) && (used > 0 || messages.length > 0)) {
        truncated = true;
        break;
      }
      used += size;
      attached.push(...files);
      messages.push(message);
      if (starts !== undefined && starts.context !== undefined) {
        context.set(message.id, starts.context);
      }
      throughSeq = message.seq;
    }
    if (
      messages.length === 0 &&
      throughSeq === entry.lastReadSeq &&
      !invite &&
      reactions.length === 0
    ) {
      continue;
    }
    if (!truncated && !waiting && entry.more && index === entry.messages.length) {
      truncated = true;
    }
    channels.push({
      pending: entry,
      messages,
      ...(context.size === 0 ? {} : { context }),
      throughSeq,
      invite,
      reactions,
      ...(reactions.length === 0 ? {} : { reactionsThrough: reactions.at(-1)?.reactionId }),
    });
  }
  return { channels, truncated, waitUntil };
}

const fnv1a = (text: string, seed: number) => {
  let hash = seed;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

/**
 * The delivery's ids derive from the member's read markers before it, so a retry after a crash
 * replays the committed dispatch and learns from its message how far it reached.
 */
function channelDeliveryIds(
  member: ChannelMemberRef,
  pending: ReadonlyArray<Channels.PendingChannelDelivery>,
) {
  const key = pending
    .map(
      (entry) =>
        `${entry.channel.channelId}\u0000${entry.joinedAt}\u0000${entry.lastReadSeq}\u0000${
          entry.invitedBy === null ? 0 : 1
        }\u0000${entry.reactionsDeliveredId}`,
    )
    .toSorted()
    .join("\u0001");
  const hash = `${fnv1a(key, 0x811c9dc5)}${fnv1a(key, 0x01000193)}`;
  return {
    commandId: CommandId.make(`channel-delivery:${member.threadId}:${hash}`),
    messageId: MessageId.make(`channel-delivery-message:${member.threadId}:${hash}`),
  };
}

export class ChannelDeliveryReactor extends Context.Service<
  ChannelDeliveryReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Checks one member now: delivers what it should receive and keeps its memberships valid. */
    readonly recheck: (member: ChannelMemberRef) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/channels/ChannelDeliveryReactor") {}

export const make = Effect.gen(function* () {
  const channels = yield* Channels.ChannelService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const localEnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;

  const deliver = Effect.fn("ChannelDeliveryReactor.deliver")(function* (member: ChannelMemberRef) {
    const memberships = yield* channels.pendingDelivery(member);
    if (memberships.length === 0) return false;
    const shell = yield* threads.getThreadShell(member.threadId);
    if (shell === null) {
      yield* channels.removeThreadMemberships(member);
      return false;
    }
    // The privilege boundary: a member whose mode no longer matches leaves those channels.
    if (memberships.some((entry) => entry.permissionLevel !== shell.runtimeMode)) {
      yield* channels.removeThreadMemberships(member, shell.runtimeMode);
    }
    if (shell.archivedAt !== null) return false;
    const current = memberships.filter((entry) => entry.permissionLevel === shell.runtimeMode);
    const nowMs = yield* Clock.currentTimeMillis;
    const plan = planChannelDelivery(member, current, {
      holding: memberHoldsUntagged(shell),
      working: memberThreadIsWorking(shell),
      settled: shell.settledOverride === "settled",
      nowMs,
    });
    if (plan.waitUntil !== undefined) yield* recheckAt(member, plan.waitUntil - nowMs);
    if (plan.channels.length === 0) return false;
    const silent = plan.channels.every(
      (entry) => entry.messages.length === 0 && !entry.invite && entry.reactions.length === 0,
    );
    if (silent) {
      // Only the member's own messages were new.
      yield* channels.recordDelivery(
        member,
        plan.channels.map((entry) => ({
          channelId: entry.pending.channel.channelId,
          throughSeq: entry.throughSeq,
          invite: false,
        })),
      );
      return plan.truncated;
    }
    const shown = plan.channels.filter(
      (entry) => entry.messages.length > 0 || entry.invite || entry.reactions.length > 0,
    );
    const channelDelivery: OrchestrationV2ChannelDelivery = {
      channels: plan.channels.map((entry) => ({
        ownerEnvironmentId: entry.pending.channel.ownerEnvironmentId,
        channelId: entry.pending.channel.channelId,
        throughSeq: entry.throughSeq,
        ...(entry.reactionsThrough === undefined
          ? {}
          : { reactionsThrough: entry.reactionsThrough }),
      })),
    };
    const ids = channelDeliveryIds(member, current);
    const attachments = yield* channels.copyAttachmentsForThread(
      member.threadId,
      ids.messageId,
      shown.flatMap((entry) => entry.messages.flatMap(deliveredAttachments)),
    );
    const sent = yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: ids.commandId,
      threadId: member.threadId,
      messageId: ids.messageId,
      text: channelDeliveryText(member, shown, plan.truncated),
      attachments,
      // Never "steer": that fails on an idle thread. The orchestrator never restarts for it.
      mode: "auto",
      channelDelivery,
      createdBy: "agent",
      creationSource: "server",
    });
    // A replay reports what the first attempt delivered, which may be less than this plan; the
    // rest goes out on the next check.
    const delivered = sent.message.channelDelivery ?? channelDelivery;
    const invites = new Set(
      plan.channels.filter((entry) => entry.invite).map((entry) => entry.pending.channel.channelId),
    );
    yield* channels.recordDelivery(
      member,
      delivered.channels.map((entry) => ({
        channelId: entry.channelId,
        throughSeq: entry.throughSeq,
        invite: invites.has(entry.channelId),
        reactionsThrough: entry.reactionsThrough,
      })),
    );
    const moved = delivered.channels.some((entry) => {
      const before = current.find((pending) => pending.channel.channelId === entry.channelId);
      return (
        before !== undefined &&
        (entry.throughSeq > before.lastReadSeq ||
          (entry.reactionsThrough ?? 0) > before.reactionsDeliveredId)
      );
    });
    return plan.truncated || (sent.dispatch.replayed === true && moved);
  });

  const checks = yield* FiberSet.make<void>();
  // Rechecks after a wait for files; apart from `checks`, so draining does not wait for them.
  const timers = yield* FiberSet.make<void>();
  const timed = new Set<string>();
  const recheckAt = (member: ChannelMemberRef, delayMs: number) =>
    Effect.suspend(() => {
      const key = keyOf(member);
      if (timed.has(key)) return Effect.void;
      timed.add(key);
      return Effect.sleep(Duration.millis(Math.max(delayMs, 0))).pipe(
        Effect.andThen(Effect.sync(() => timed.delete(key))),
        Effect.andThen(Effect.suspend(() => recheck(member))),
        Effect.onInterrupt(() => Effect.sync(() => timed.delete(key))),
        FiberSet.run(timers),
        Effect.asVoid,
      );
    });
  const slots = yield* Semaphore.make(4);
  // One check per member at a time; triggers during a check coalesce into one more pass.
  const states = new Map<string, "queued" | "running" | "rerun">();
  const keyOf = (member: ChannelMemberRef) => `${member.environmentId}\u0000${member.threadId}`;
  const check = (member: ChannelMemberRef): Effect.Effect<void> => {
    const key = keyOf(member);
    return Effect.sync(() => states.set(key, "running")).pipe(
      Effect.andThen(deliver(member)),
      Effect.catch((error) =>
        Effect.logWarning("channel delivery failed", { threadId: member.threadId, error }).pipe(
          Effect.as(false),
        ),
      ),
      Effect.catchDefect((defect) =>
        Effect.logWarning("channel delivery failed", {
          threadId: member.threadId,
          cause: Cause.pretty(Cause.die(defect)),
        }).pipe(Effect.as(false)),
      ),
      // An interrupted check (shutdown) must not leave the member marked as in progress.
      Effect.onInterrupt(() => Effect.sync(() => states.delete(key))),
      slots.withPermits(1),
      Effect.flatMap((again) =>
        Effect.suspend(() => {
          if (again || states.get(key) === "rerun") return check(member);
          states.delete(key);
          return Effect.void;
        }),
      ),
    );
  };
  const recheck = (member: ChannelMemberRef): Effect.Effect<void> =>
    Effect.suspend(() => {
      // Members on linked environments are delivered by their own server.
      if (member.environmentId !== localEnvironmentId) return Effect.void;
      const key = keyOf(member);
      const state = states.get(key);
      if (state === "running") states.set(key, "rerun");
      if (state !== undefined) return Effect.void;
      states.set(key, "queued");
      return check(member).pipe(FiberSet.run(checks), Effect.asVoid);
    });
  const recheckThread = (threadId: OrchestrationV2DomainEvent["threadId"]) =>
    recheck({ environmentId: localEnvironmentId, threadId });
  const recheckAll = (channelId?: ChannelId) =>
    channels.memberRefs(channelId).pipe(
      Effect.flatMap((members) => Effect.forEach(members, recheck, { discard: true })),
      Effect.catch((error) => Effect.logWarning("channel delivery sweep failed", { error })),
    );

  const keepTitle = (threadId: OrchestrationV2DomainEvent["threadId"], title: string) =>
    channels
      .refreshMemberTitle({ environmentId: localEnvironmentId, threadId }, title)
      .pipe(Effect.catch((error) => Effect.logWarning("channel title refresh failed", { error })));

  const isForegroundItem = makeForegroundWorkTracker();
  // Only events after which the thread may have stopped working, or its membership changed.
  const processEvent = (event: OrchestrationV2DomainEvent): Effect.Effect<void> => {
    const foreground = isForegroundItem(event);
    switch (event.type) {
      case "thread.metadata-updated":
        return keepTitle(event.threadId, event.payload.title);
      case "thread.deleted":
        // The title outlives the thread: the channels it leaves keep naming it.
        return keepTitle(event.threadId, event.payload.title).pipe(
          Effect.andThen(recheckThread(event.threadId)),
        );
      case "thread.unarchived":
      case "thread.runtime-mode-updated":
      case "thread.pull-request-link-updated":
      case "provider-session.detached":
      case "run.background-work-cancelled":
      case "runtime-request.updated":
        return recheckThread(event.threadId);
      case "subagent.updated":
        return isOrchestrationV2WorkActive(event.payload.status)
          ? Effect.void
          : recheckThread(event.threadId);
      case "provider-thread.updated":
        return backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])
          ? Effect.void
          : recheckThread(event.threadId);
      case "turn-item.updated":
        return !foreground && turnItemUpdateCanEndBackgroundWork(event.payload)
          ? recheckThread(event.threadId)
          : Effect.void;
      case "provider-session.updated":
        return event.payload.status !== "starting" && event.payload.status !== "running"
          ? recheckThread(event.threadId)
          : Effect.void;
      case "run.updated":
        return ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
          event.payload.status,
        )
          ? recheckThread(event.threadId)
          : Effect.void;
      default:
        return Effect.void;
    }
  };

  const start = Effect.fn("ChannelDeliveryReactor.start")(function* () {
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, processEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Channel delivery event stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(channels.deliveryTriggers, (channelId) => recheckAll(channelId)),
    );
    // Also the recovery after a restart: whatever stopped while the server was down.
    yield* forkParked(recheckAll().pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.asVoid));
  });

  return ChannelDeliveryReactor.of({
    start,
    recheck,
    drain: FiberSet.awaitEmpty(checks),
  });
});
