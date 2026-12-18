import {
  type ChannelError,
  ChannelId,
  type ChannelMessage,
  type ChannelParticipant,
  type ChannelRef,
  OrchestratorMcpFailure,
  ThreadId,
  UnknownUnionMember,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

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
export const LONG_CHANNEL_MESSAGE_CHARS = 1500;

const USER_HANDLE = "user";

const channelFailure = (error: ChannelError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The calling thread as a channel member, and the channel it names, owned here for now. */
const context = Effect.fn("mcp.channelContext")(function* (channelId?: ChannelId) {
  const scope = yield* McpInvocationContext.requireThreadScope(
    yield* McpInvocationContext.McpInvocationContext,
    "Channels",
  );
  const member = { environmentId: scope.environmentId, threadId: scope.thread.threadId };
  const channel: ChannelRef | undefined =
    channelId === undefined
      ? undefined
      : { ownerEnvironmentId: scope.environmentId, channelId: ChannelId.make(channelId) };
  return {
    scope,
    member,
    actor: { kind: "agent", ...member } satisfies ChannelParticipant,
    channel,
    channels: yield* Channels.ChannelService,
  };
});

const handleOf = (participant: ChannelMessage["author"]) =>
  participant instanceof UnknownUnionMember
    ? participant.value
    : participant.kind === "user"
      ? USER_HANDLE
      : participant.threadId;

const toolMessage = (message: ChannelMessage) => ({
  id: message.id,
  seq: message.seq,
  from: handleOf(message.author),
  at: message.createdAt,
  text: message.amendment?.text ?? message.text,
  ...(message.tags.length === 0 ? {} : { tags: message.tags.map(handleOf) }),
  ...(message.amendment === undefined ? {} : { amendedFrom: message.text }),
});

const parseTags = (
  environmentId: McpInvocationContext.McpInvocationScope["environmentId"],
  tags: ReadonlyArray<string>,
): ReadonlyArray<ChannelParticipant> =>
  tags.map((tag) => {
    const handle = tag.trim().replace(/^@/, "");
    return handle.toLowerCase() === USER_HANDLE
      ? { kind: "user" }
      : { kind: "agent", environmentId, threadId: ThreadId.make(handle) };
  });

const postNote = (text: string, deliveryHeld: boolean) => {
  const notes = [
    ...(deliveryHeld
      ? [
          "Delivery to agents in this channel is on hold after many agent messages in a row, and the user has been notified. Do not wait for replies; the user releases it.",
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

const handlers = {
  t3_channel_create: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, actor, channels } = yield* context();
      const shell = yield* channels
        .create(actor, {
          ownerEnvironmentId: scope.environmentId,
          name: input.name,
          description: input.description,
        })
        .pipe(Effect.mapError(channelFailure));
      return { channelId: shell.channelId, name: shell.name };
    }),
  ),
  t3_channel_post: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, actor, channel, channels } = yield* context(input.channel);
      if (channel === undefined) return yield* invalid("Pass `channel`.");
      if (input.amends !== undefined) {
        if ((input.tags?.length ?? 0) > 0) {
          return yield* invalid(
            "An amendment cannot tag anyone. Post a new message to tag a member or the user.",
          );
        }
        const amended = yield* channels
          .amend(actor, { channel, messageId: input.amends, text: input.text })
          .pipe(Effect.mapError(channelFailure));
        return { messageId: amended.id, ...postNote(input.text, false) };
      }
      const posted = yield* channels
        .post(actor, {
          channel,
          text: input.text,
          tags: parseTags(scope.environmentId, input.tags ?? []),
        })
        .pipe(Effect.mapError(channelFailure));
      return { messageId: posted.message.id, ...postNote(input.text, posted.deliveryHeld) };
    }),
  ),
  t3_channel_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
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
      const unread = input.unread === true;
      const page = yield* channels
        .memberRead(member, { channel, unread, before: input.before })
        .pipe(Effect.mapError(channelFailure));
      const newest = page.messages.at(-1)?.seq;
      // Read means the messages entered this thread's context.
      if (newest !== undefined && newest > page.lastReadSeq) {
        yield* channels
          .advanceReadMarker({ channel, member, lastReadSeq: newest })
          .pipe(Effect.mapError(channelFailure));
      }
      return {
        channelId: channel.channelId,
        name: page.name,
        description: page.description,
        members: page.members.map(({ threadId, title }) => ({ threadId, title })),
        messages: page.messages.map(toolMessage),
        ...(page.before === null || unread ? {} : { older: page.before }),
        ...(unread && page.more ? { more: true } : {}),
      };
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
        return { members: page.members.map(({ threadId, title }) => ({ threadId, title })) };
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
} satisfies McpToolAccess.Handlers<typeof ChannelToolkit.tools>;

export const layer = McpToolAccess.toLayer(ChannelToolkit, handlers);
