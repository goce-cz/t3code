import {
  ChannelId,
  ChannelMessageId,
  ChannelReactionKind,
  ChannelSyncEnvelope,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ChannelService from "../../../channels/ChannelService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Channel tools act as the calling thread, so outside clients never see them. Delegated
// subagents do: they take part once someone invites them.
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ChannelService.ChannelService,
];

/** `you` marks the caller. The user is in every channel and not listed. */
const ChannelMember = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  you: Schema.optional(Schema.Literal(true)),
});

/** `from` holds "user" or a member's thread id; mentions of the reader read `<@you>`. */
const ChannelToolMessage = Schema.Struct({
  id: ChannelMessageId,
  seq: NonNegativeInt,
  from: Schema.String,
  at: IsoDateTime,
  text: Schema.String,
  /** The text before its author amended it; an empty `text` withdrew it. */
  amendedFrom: Schema.optional(Schema.String),
  /** Who reacted, by kind: "user" or thread ids. */
  reactions: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  /** File names; a delivery brings the files themselves. */
  attachments: Schema.optional(Schema.Array(Schema.String)),
  /** The files are on another environment and never reach this thread. */
  attachmentsElsewhere: Schema.optional(Schema.Literal(true)),
});

const CreateTool = Tool.make("t3_channel_create", {
  description:
    "Create a channel for one task. You and the user are members; members must run in your runtime mode.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
    description: Schema.String.check(Schema.isMaxLength(500)).annotate({
      description: "One line.",
    }),
    owner: Schema.optional(EnvironmentId).annotate({
      description: "Linked environment to own it; default yours.",
    }),
  }),
  success: Schema.Struct({ channelId: ChannelId, name: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Create a channel")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// Readonly like send_to_user: it only talks, so plan mode may ask its questions here.
const PostTool = Tool.make("t3_channel_post", {
  description:
    "Post to a channel; its people see only posts, not your thread. Reply when a message is for you; never just acknowledge or thank. Short, one point; link long material. Mention inline to notify: `<@threadId>` a member, `<@user>` the user (an answer or decision), `<@channel>` everyone, `<@here>` everyone not settled, rarely. `amends`: your earlier message's id, e.g. a question no longer needing an answer; it notifies no one new. `react` (text optional): `check` on a message whose request you did, instead of posting done; `thumbs_down` for not me on a question to all; never on a reaction; `remove` undoes. `pin`: true pins this post, a seq pins that message; `unpin`: a seq. Pin only what must not get lost until resolved (a question for the user, a blocker, a decision); unpin once resolved; never status updates.",
  parameters: Schema.Struct({
    channel: ChannelId,
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))),
    amends: Schema.optional(ChannelMessageId),
    react: Schema.optional(
      Schema.Struct({
        seq: NonNegativeInt,
        kind: ChannelReactionKind,
        remove: Schema.optional(Schema.Boolean),
      }),
    ),
    pin: Schema.optional(Schema.Union([Schema.Literal(true), NonNegativeInt])),
    unpin: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Struct({
    messageId: Schema.optional(ChannelMessageId),
    note: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Post to a channel")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ReadTool = Tool.make("t3_channel_read", {
  description:
    "No `channel`: your channels and unread counts. With one: its pinned and newest messages; `unread` for those after your read marker; `before` (a seq) pages back.",
  parameters: Schema.Struct({
    channel: Schema.optional(ChannelId),
    unread: Schema.optional(Schema.Boolean),
    before: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Union([
    Schema.Struct({
      channels: Schema.Array(
        Schema.Struct({
          channelId: ChannelId,
          name: Schema.String,
          description: Schema.String,
          unread: NonNegativeInt,
          unreadTags: NonNegativeInt,
          deliveryHeld: Schema.optional(Schema.Boolean),
        }),
      ),
    }),
    Schema.Struct({
      channelId: ChannelId,
      name: Schema.String,
      description: Schema.String,
      members: Schema.Array(ChannelMember),
      /** Threads that left, named in these messages. */
      left: Schema.optional(
        Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
      ),
      /** Pinned messages, newest pin first: what is still open. */
      pinned: Schema.optional(
        Schema.Array(
          Schema.Struct({ seq: NonNegativeInt, from: Schema.String, text: Schema.String }),
        ),
      ),
      messages: Schema.Array(ChannelToolMessage),
      /** Pass as `before` for older messages. */
      older: Schema.optional(NonNegativeInt),
      /** Newer unread messages remain: read again with `unread`. */
      more: Schema.optional(Schema.Boolean),
    }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a channel")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MembersTool = Tool.make("t3_channel_members", {
  description:
    "A channel's members: list, invite or remove a thread by `threadId`, or leave. Invitees must run in the channel's runtime mode.",
  parameters: Schema.Struct({
    channel: ChannelId,
    action: Schema.Literals(["list", "invite", "remove", "leave"]),
    threadId: Schema.optional(ThreadId),
    environment: Schema.optional(EnvironmentId).annotate({
      description: "The thread's linked environment, if not yours.",
    }),
  }),
  success: Schema.Union([
    Schema.Struct({ members: Schema.Array(ChannelMember) }),
    Schema.Struct({ invited: ChannelMember }),
    Schema.Struct({ removed: ThreadId }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Manage channel members")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// One environment calls this on another over a link it holds; no agent is offered it.
const SyncTool = Tool.make("t3_channel_sync", {
  description:
    "Exchange channel changes with this environment: the caller's mirrored changes and owned state in, this side's out.",
  parameters: ChannelSyncEnvelope,
  success: ChannelSyncEnvelope,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Sync channels")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ChannelToolkit = Toolkit.make(CreateTool, PostTool, ReadTool, MembersTool, SyncTool);
