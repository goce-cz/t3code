import { ChannelId, UnknownUnionMember } from "@t3tools/contracts/baseSchemas";
import type {
  ChannelError,
  ChannelMember,
  ChannelMemberRef,
  ChannelMessage,
  ChannelParticipant,
  ChannelPin,
  ChannelRef,
  ChannelShell,
} from "@t3tools/contracts/channel";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";

import { channelMessageLine } from "../../../channels/ChannelDeliveryReactor.ts";
import { channelReplyTarget, channelTextFor } from "../../../channels/channelMentions.ts";
import { exchange } from "../../../channels/ChannelSync.ts";
import * as Channels from "../../../channels/ChannelService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertSameLink, fencingLinkOrigin } from "../../linkOrigin.ts";
import {
  assertSendableThread,
  loadCaller,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { ChannelToolkit } from "./tools.ts";

/** Past this a post gets a note, never a refusal. */
const LONG_CHANNEL_MESSAGE_CHARS = 1500;
/** How much of a pinned message's first line a read lists. */
const PIN_LINE_CHARS = 160;

const USER_HANDLE = "user";

const channelFailure = (error: ChannelError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const BARE_UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * The channel `channelId` names: its id, the bare uuid, or `#name` among `named`. Channel ids are
 * unique across environments, so this server finds a channel it mirrors from a linked owner by id.
 */
const channelNamed = Effect.fn("mcp.channelNamed")(function* (
  environmentId: ChannelRef["ownerEnvironmentId"],
  channelId: ChannelId | undefined,
  named: Effect.Effect<ReadonlyArray<ChannelShell>, OrchestratorMcpFailure>,
  notFound: (name: string, count: number) => string,
) {
  // Agents name a channel the way its header shows it: the id, the bare uuid, or `#name`.
  let id: string | undefined = channelId;
  if (id !== undefined && !id.startsWith("channel:")) {
    if (BARE_UUID.test(id)) {
      id = `channel:${id}`;
    } else {
      const name = id.replace(/^#/, "").toLowerCase();
      const matches = (yield* named).filter((shell) => shell.name.toLowerCase() === name);
      if (matches.length !== 1) return yield* invalid(notFound(name, matches.length));
      id = matches[0]!.channelId;
    }
  }
  return id === undefined
    ? undefined
    : ({ ownerEnvironmentId: environmentId, channelId: ChannelId.make(id) } satisfies ChannelRef);
});

/** The calling thread as a channel member, and the channel it names. */
const context = Effect.fn("mcp.channelContext")(function* (channelId?: ChannelId) {
  const scope = yield* McpInvocationContext.requireThreadScope(
    yield* McpInvocationContext.McpInvocationContext,
    "Channels",
  );
  const member = { environmentId: scope.environmentId, threadId: scope.thread.threadId };
  const channels = yield* Channels.ChannelService;
  const channel = yield* channelNamed(
    scope.environmentId,
    channelId,
    channels.memberChannels(member).pipe(
      Effect.map((joined) => joined.map(({ shell }) => shell)),
      Effect.mapError(channelFailure),
    ),
    (name, count) =>
      count === 0
        ? `You are in no channel named ${name}. A member can invite you; otherwise pass the id, \`channel:<uuid>\`.`
        : `Several of your channels are named ${name}. Pass the id, \`channel:<uuid>\`.`,
  );
  return {
    scope,
    member,
    actor: { kind: "agent", ...member } satisfies ChannelParticipant,
    channel,
    channels,
    via: undefined,
  };
});

/** An OAuth client's registered name, which a model calling the tool cannot choose. */
const viaOf = (client: McpInvocationContext.McpClientCaller | undefined) => {
  const name = client?.label.replace(/\s+/g, " ").trim() ?? "";
  return name === "" || name === "MCP client" ? "an outside app" : name;
};

/**
 * An outside client reads and posts as the user who approved it, in every channel here that is
 * not archived. A linked environment takes part through sync instead.
 */
const appContext = Effect.fn("mcp.channelAppContext")(function* (channelId?: ChannelId) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.client?.linked === true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A linked environment shares channels through t3_channel_sync.",
    });
  }
  const channels = yield* Channels.ChannelService;
  const open = channels.list().pipe(
    Effect.map((shells) => shells.filter((shell) => !shell.archived)),
    Effect.mapError(channelFailure),
  );
  const channel = yield* channelNamed(scope.environmentId, channelId, open, (name, count) =>
    count === 0
      ? `No channel is named ${name}. Read without \`channel\` to list them.`
      : `Several channels are named ${name}. Pass the id, \`channel:<uuid>\`.`,
  );
  return {
    scope,
    member: undefined,
    actor: { kind: "user" } satisfies ChannelParticipant,
    channel,
    channels,
    open,
    via: viaOf(scope.client),
  };
});

/** Fenced work never reaches this environment's links, so it cannot take channels across them. */
const assertMayUseLinks = (caller: Parameters<typeof fencingLinkOrigin>[0]) =>
  fencingLinkOrigin(caller) === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This work was started through a linked environment, so it cannot share channels with other environments.",
        }),
      );

const handleOf = (participant: ChannelMessage["author"]) =>
  participant instanceof UnknownUnionMember
    ? participant.value
    : participant.kind === "user"
      ? USER_HANDLE
      : participant.threadId;

/**
 * A message as a read returns it. `roots` holds the messages a reply's root may be among, so the
 * reply names it as deliveries do: `[12] "first line"`.
 */
const toolMessage =
  (reader: ChannelMemberRef | undefined, roots: ReadonlyMap<string, ChannelMessage>) =>
  (message: ChannelMessage) => ({
    id: message.id,
    seq: message.seq,
    from: handleOf(message.author),
    at: message.createdAt,
    text: channelTextFor(message.amendment?.text ?? message.text, reader),
    ...(message.amendment === undefined
      ? {}
      : { amendedFrom: channelTextFor(message.text, reader) }),
    ...(message.reactions === undefined || message.reactions.length === 0
      ? {}
      : {
          reactions: Object.fromEntries(
            message.reactions.map((reaction) => [reaction.kind, reaction.by.map(handleOf)]),
          ),
        }),
    ...(message.attachments === undefined || message.amendment?.text === ""
      ? {}
      : {
          attachments: message.attachments.map((attachment) => attachment.name),
          ...(message.attachmentsElsewhere === undefined
            ? {}
            : { attachmentsElsewhere: true as const }),
        }),
    ...(message.replyTo === undefined
      ? {}
      : {
          replyTo: channelReplyTarget(message, roots.get(message.replyTo.id), reader),
        }),
    ...(message.via === undefined ? {} : { via: message.via }),
  });

/** A pin as a read lists it: the message's seq, author and first line. */
const toolPin = (reader: ChannelMemberRef | undefined) => (pin: ChannelPin) => {
  const line = channelTextFor(pin.message.amendment?.text ?? pin.message.text, reader)
    .trim()
    .split("\n", 1)[0]!;
  return {
    seq: pin.message.seq,
    from: handleOf(pin.message.author),
    text: line.length > PIN_LINE_CHARS ? `${line.slice(0, PIN_LINE_CHARS)}…` : line,
  };
};

const toolMembers = (reader: ChannelMemberRef | undefined, members: ReadonlyArray<ChannelMember>) =>
  members.map(({ threadId, title }) => ({
    threadId,
    title,
    ...(threadId === reader?.threadId ? { you: true as const } : {}),
  }));

/** Former members who wrote or reacted in `messages`, so their ids still have names. */
const toolFormerMembers = (page: Pick<Channels.MemberReadPage, "messages" | "formerMembers">) => {
  const named = new Set<string>();
  for (const message of page.messages) {
    for (const participant of [
      message.author,
      ...(message.reactions ?? []).flatMap((reaction) => reaction.by),
    ]) {
      if (!(participant instanceof UnknownUnionMember) && participant.kind === "agent") {
        named.add(participant.threadId);
      }
    }
  }
  const left = page.formerMembers
    .filter((former) => named.has(former.threadId))
    .map(({ threadId, title }) => ({ threadId, title }));
  return left.length === 0 ? {} : { left };
};

const postNote = (text: string, deliveryHeld: boolean, pending = false) => {
  const notes = [
    ...(pending
      ? [
          "The channel is owned by a linked environment: your message is queued here and appears in the channel once that environment accepts it.",
        ]
      : []),
    ...(deliveryHeld
      ? [
          pending
            ? "When this environment last heard from the owner, delivery to agents was on hold after many agent messages in a row; do not wait for replies."
            : "Delivery to agents in this channel is on hold after many agent messages in a row, and the user has been notified. Do not wait for replies; the user releases it.",
        ]
      : []),
    ...(text.length > LONG_CHANNEL_MESSAGE_CHARS
      ? [
          "This is long for a channel. Next time put the detail in a file or your thread and post a one-line summary with its link.",
        ]
      : []),
  ];
  return notes.length === 0 ? {} : { note: notes.join(" ") };
};

const ARRIVED_NOTE =
  'These arrived while you were writing; nothing in your call was applied. Do not restate them in your words: to agree with one, react `thumbs_up` on it; with the same result or problem, react or post a few words ("Same here."). Post again only what is new (it posts unless more arrived meanwhile); otherwise end.';

/** A call held back for what arrived meanwhile, the messages as a delivery shows them. */
const toolArrived = (arrived: Channels.ArrivedWhilePosting) => ({
  notPosted: true as const,
  arrived: arrived.messages.map((message) =>
    channelMessageLine(
      arrived.member,
      message,
      { threads: arrived.threads, named: [...arrived.members, ...arrived.formerMembers] },
      false,
    ),
  ),
  note: [
    ARRIVED_NOTE,
    ...(arrived.more ? ["More arrived after these: read them with t3_channel_read `unread`."] : []),
  ].join(" "),
});

/** A read page as `t3_channel_read` returns it; `reader` is undefined for an outside app. */
const toolPage = (
  channel: ChannelRef,
  reader: ChannelMemberRef | undefined,
  page: Channels.MemberReadPage,
  unread: boolean,
) => ({
  channelId: channel.channelId,
  name: page.name,
  description: page.description,
  members: toolMembers(reader, page.members),
  ...toolFormerMembers(page),
  ...(page.pins.length === 0 ? {} : { pinned: page.pins.map(toolPin(reader)) }),
  messages: page.messages.map(
    toolMessage(
      reader,
      new Map([...page.messages, ...(page.roots ?? [])].map((message) => [message.id, message])),
    ),
  ),
  ...(page.before === null || unread ? {} : { older: page.before }),
  ...(unread && page.more ? { more: true } : {}),
});

/**
 * An outside app's post reaches every agent in the channel, so like `t3_thread_send` it may not
 * reach agents running in broader modes than the app was approved for.
 */
const assertChannelWithinLimits = Effect.fn("mcp.channelWithinLimits")(function* (
  channels: Channels.ChannelService["Service"],
  channel: ChannelRef,
  runtimeMode: RuntimeMode,
) {
  const shell = (yield* channels.list().pipe(Effect.mapError(channelFailure))).find(
    (candidate) => candidate.channelId === channel.channelId,
  );
  if (shell !== undefined && isRuntimeModeAbove(shell.permissionLevel, runtimeMode)) {
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `#${shell.name} is for ${shell.permissionLevel} threads, above this app's ${runtimeMode} access, so it cannot post there.`,
    });
  }
});

const handlers = {
  t3_channel_create: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, actor, channels } = yield* context();
      const owner = input.owner ?? scope.environmentId;
      if (owner !== scope.environmentId) yield* assertMayUseLinks(yield* loadCaller());
      const shell = yield* channels
        .create(actor, {
          ownerEnvironmentId: owner,
          name: input.name,
          description: input.description,
        })
        .pipe(Effect.mapError(channelFailure));
      return { channelId: shell.channelId, name: shell.name };
    }),
  ),
  t3_channel_post: McpToolAccess.actsAsCallerOrClient((input, caller) =>
    Effect.gen(function* () {
      const outside = caller.scope.thread === undefined;
      if (outside) {
        if (input.react !== undefined || typeof input.pin === "number" || input.unpin !== undefined)
          return yield* invalid(
            "An outside app only posts and amends its own messages: pass `text`, with `replyTo`, `amends` or `pin: true`. Reactions and pinning other messages are not available to it.",
          );
        if (input.text === undefined) return yield* invalid("Pass `text`.");
      }
      const { actor, member, channel, channels, via } = outside
        ? yield* appContext(input.channel)
        : yield* context(input.channel);
      if (channel === undefined) return yield* invalid("Pass `channel`.");
      if (outside) yield* assertChannelWithinLimits(channels, channel, caller.limits.runtimeMode);
      const { text, react, unpin, replyTo } = input;
      if (replyTo !== undefined && (text === undefined || input.amends !== undefined)) {
        return yield* invalid(
          "`replyTo` goes with the `text` of a new post; an amended message stays where it is.",
        );
      }
      // `pin: true` pins the message this call posts or amends; a seq pins an existing one.
      const pinSeq = typeof input.pin === "number" ? input.pin : undefined;
      const pinThis = input.pin === true;
      if (
        text === undefined &&
        react === undefined &&
        pinSeq === undefined &&
        unpin === undefined &&
        !(pinThis && input.amends !== undefined)
      )
        return yield* invalid(
          pinThis ? "Pass `text` with `pin: true`, or a seq as `pin`." : "Pass `text` or `react`.",
        );
      // An agent's new post takes its reaction and pins along, all or nothing.
      const together = member !== undefined && text !== undefined && input.amends === undefined;
      if (react !== undefined && !together) {
        yield* channels
          .react(actor, { channel, message: react.seq, kind: react.kind, remove: react.remove })
          .pipe(Effect.mapError(channelFailure));
      }
      for (const [seq, pinned] of [
        [pinSeq, true],
        [unpin, false],
      ] as const) {
        if (seq === undefined || together) continue;
        yield* channels
          .pinMessage(actor, { channel, message: seq, pinned })
          .pipe(Effect.mapError(channelFailure));
      }
      if (text === undefined) {
        if (input.amends !== undefined) {
          if (!pinThis) return yield* invalid("Pass `text` to amend.");
          yield* channels
            .pinMessage(actor, { channel, message: input.amends, pinned: true })
            .pipe(Effect.mapError(channelFailure));
          return { messageId: input.amends };
        }
        if (pinThis) return yield* invalid("Pass `text` with `pin: true`, or a seq as `pin`.");
        return {};
      }
      if (input.amends !== undefined) {
        const amended = yield* channels
          .amend(actor, { channel, messageId: input.amends, text, via })
          .pipe(Effect.mapError(channelFailure));
        if (pinThis) {
          yield* channels
            .pinMessage(actor, { channel, message: amended.id, pinned: true })
            .pipe(Effect.mapError(channelFailure));
        }
        return { messageId: amended.id, ...postNote(text, false) };
      }
      // An agent's post comes back when others posted there first; the user's never does.
      const posted =
        member === undefined
          ? yield* channels
              .post(actor, { channel, text, pin: pinThis, replyTo, via })
              .pipe(Effect.mapError(channelFailure))
          : yield* channels
              .memberPost(member, {
                channel,
                text,
                pin: pinThis,
                replyTo,
                react:
                  react === undefined
                    ? undefined
                    : { message: react.seq, kind: react.kind, remove: react.remove },
                pins: [
                  ...(pinSeq === undefined ? [] : [{ message: pinSeq, pinned: true }]),
                  ...(unpin === undefined ? [] : [{ message: unpin, pinned: false }]),
                ],
              })
              .pipe(Effect.mapError(channelFailure));
      if ("notPosted" in posted) return toolArrived(posted);
      return {
        messageId: posted.message.id,
        ...postNote(text, posted.deliveryHeld, posted.pending === true),
      };
    }),
  ),
  t3_channel_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      if ((yield* McpInvocationContext.McpInvocationContext).thread === undefined) {
        const { channel, channels, open } = yield* appContext(input.channel);
        if (channel === undefined) {
          return {
            channels: (yield* open).map((shell) => ({
              channelId: shell.channelId,
              name: shell.name,
              description: shell.description,
              ...(shell.deliveryHeld ? { deliveryHeld: true } : {}),
            })),
          };
        }
        if (input.unread === true) {
          return yield* invalid(
            "`unread` follows a member's read marker, and an outside app has none. Read the newest messages, or page back with `before`.",
          );
        }
        // Moves no read marker: the user has not seen what an app read for them.
        const page = yield* channels
          .memberRead(undefined, { channel, before: input.before, thread: input.thread })
          .pipe(Effect.mapError(channelFailure));
        return toolPage(channel, undefined, page, false);
      }
      const { member, channel, channels } = yield* context(input.channel);
      if (channel === undefined) {
        const joined = yield* channels.memberChannels(member).pipe(Effect.mapError(channelFailure));
        return {
          channels: joined
            .filter(({ shell }) => !shell.archived)
            .map(({ shell, unreadCount, unreadTagCount }) => ({
              channelId: shell.channelId,
              name: shell.name,
              description: shell.description,
              unread: unreadCount,
              unreadTags: unreadTagCount,
              ...(shell.deliveryHeld ? { deliveryHeld: true } : {}),
            })),
        };
      }
      const thread = input.thread;
      const unread = input.unread === true && thread === undefined;
      const page = yield* channels
        .memberRead(member, { channel, unread, before: input.before, thread })
        .pipe(Effect.mapError(channelFailure));
      const newest = page.messages.at(-1)?.seq;
      // Read means the messages entered this thread's context; one thread skips the messages
      // between its replies, so it moves no marker.
      if (thread === undefined && newest !== undefined && newest > page.lastReadSeq) {
        yield* channels
          .advanceReadMarker({ channel, member, lastReadSeq: newest })
          .pipe(Effect.mapError(channelFailure));
      }
      return toolPage(channel, member, page, unread);
    }),
  ),
  t3_channel_members: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, member, actor, channel, channels } = yield* context(input.channel);
      if (channel === undefined) return yield* invalid("Pass `channel`.");
      if (input.action === "list") {
        // `before: 0` reads no messages, only the members.
        const page = yield* channels
          .memberRead(member, { channel, before: 0 })
          .pipe(Effect.mapError(channelFailure));
        return { members: toolMembers(member, page.members) };
      }
      if (input.action === "leave") {
        yield* channels
          .removeMember(actor, { channel, member })
          .pipe(Effect.mapError(channelFailure));
        return { removed: member.threadId };
      }
      if (input.threadId === undefined)
        return yield* invalid(`Pass \`threadId\` to ${input.action}.`);
      const caller = yield* loadCaller();
      if (input.environment !== undefined && input.environment !== scope.environmentId) {
        // Checked against its mode and link where it runs, when the channel reaches it.
        yield* assertMayUseLinks(caller);
        const remote = { environmentId: input.environment, threadId: input.threadId };
        if (input.action === "remove") {
          yield* channels
            .removeMember(actor, { channel, member: remote })
            .pipe(Effect.mapError(channelFailure));
          return { removed: input.threadId };
        }
        const invited = yield* channels
          .inviteMember(actor, { channel, member: remote })
          .pipe(Effect.mapError(channelFailure));
        return { invited: { threadId: invited.threadId, title: invited.title } };
      }
      const target = yield* caller.threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(unavailable));
      const targetRef = { environmentId: scope.environmentId, threadId: input.threadId };
      if (input.action === "remove") {
        if (target !== null && target.deletedAt === null) yield* assertSameLink(caller, target);
        yield* channels
          .removeMember(actor, { channel, member: targetRef })
          .pipe(Effect.mapError(channelFailure));
        return { removed: input.threadId };
      }
      if (target === null || target.deletedAt !== null) {
        return yield* threadNotFound(
          caller.threads,
          scope,
          input.threadId,
          `No thread has id ${input.threadId}.`,
        );
      }
      yield* assertSendableThread(target, member.threadId);
      // Fenced work may bring in only its own link's threads, and may not be brought in by others.
      yield* assertSameLink(caller, target);
      const targetFence = fencingLinkOrigin({
        scope: { ...scope, client: undefined },
        caller: target,
      });
      if (
        targetFence !== undefined &&
        targetFence.sessionId !== fencingLinkOrigin(caller)?.sessionId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `Thread ${target.id} was started from ${targetFence.label} through a linked environment, so it may join only channels of threads that link started.`,
        });
      }
      const invited = yield* channels
        .inviteMember(actor, { channel, member: targetRef })
        .pipe(Effect.mapError(channelFailure));
      return { invited: { threadId: invited.threadId, title: invited.title } };
    }),
  ),
  t3_channel_sync: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const client = scope.client;
        if (client?.linked !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked T3 Code environment syncs channels.",
          });
        }
        return yield* exchange(
          {
            environmentId: input.from,
            direction: "incoming",
            sessionId: client.sessionId,
            access:
              client.access === "read-only"
                ? "read-only"
                : McpInvocationContext.clientModeCeiling(client).runtimeMode,
          },
          input,
        ).pipe(Effect.mapError(channelFailure));
      }),
    { linkedCallers: "allowed" },
  ),
} satisfies McpToolAccess.Handlers<typeof ChannelToolkit.tools>;

export const layer = McpToolAccess.toLayer(ChannelToolkit, handlers);
