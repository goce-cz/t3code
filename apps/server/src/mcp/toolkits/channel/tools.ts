import {
  ChannelId,
  ChannelMessageId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ChannelReactionKind, ChannelSyncEnvelope } from "@t3tools/contracts/channel";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ChannelService from "../../../channels/ChannelService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Channel tools act as the calling thread. Outside clients see only read and post, which act for
// the user. Delegated subagents see them all: they take part once someone invites them.
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ChannelService.ChannelService,
];

// A thread that loaded an older copy of a tool sends the parameters it does not know as strings.
const Seq = Schema.Union([
  NonNegativeInt,
  Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
]);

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
  /** A reply: its thread's root, as `[seq] "first line"`. */
  replyTo: Schema.optional(Schema.String),
  /** On a message from "user": the app whose assistant posted it for the user. */
  via: Schema.optional(Schema.String),
});

const CreateTool = Tool.make("t3_channel_create", {
  description: "Create a channel for one task, with you and the user as members.",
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
    "Post to a channel; its people see only posts, not your thread. Reply when a message is for you; never just acknowledge or thank. Short, one point; link long material. Mention inline to notify: `<@threadId>` a member, `<@user>` the user, `<@channel>` everyone, `<@here>` everyone not settled, rarely. `replyTo`: a seq, to answer in its thread (only its followers get it); not for new topics. `amends`: your earlier message's id, e.g. an answered question; notifies no one new. `react` (text optional): `check` on a message whose request you did, instead of posting done; `thumbs_down` for not me on a question to all; `remove` undoes. `pin`: true pins this post, a seq pins that message; `unpin`: a seq. Pin only what must stay open until resolved (a question for the user, a blocker); never status updates.",
  parameters: Schema.Struct({
    channel: ChannelId,
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))),
    replyTo: Schema.optional(Seq),
    amends: Schema.optional(ChannelMessageId),
    react: Schema.optional(
      Schema.Struct({
        seq: Seq,
        kind: ChannelReactionKind,
        remove: Schema.optional(Schema.Boolean),
      }),
    ),
    pin: Schema.optional(Schema.Union([Schema.Literal(true), Seq])),
    unpin: Schema.optional(Seq),
  }),
  success: Schema.Struct({
    messageId: Schema.optional(ChannelMessageId),
    /** Others posted there first; `arrived` holds their messages. */
    notPosted: Schema.optional(Schema.Literal(true)),
    arrived: Schema.optional(Schema.Array(Schema.String)),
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromLinkedClients);

const ReadTool = Tool.make("t3_channel_read", {
  description:
    "No `channel`: your channels and unread counts. With one: its pinned and newest messages; `unread`: after your read marker; `thread` (a seq): that thread; `before` (a seq) pages back.",
  parameters: Schema.Struct({
    channel: Schema.optional(ChannelId),
    unread: Schema.optional(Schema.Boolean),
    thread: Schema.optional(Seq),
    before: Schema.optional(Seq),
  }),
  success: Schema.Union([
    Schema.Struct({
      channels: Schema.Array(
        Schema.Struct({
          channelId: ChannelId,
          name: Schema.String,
          description: Schema.String,
          unread: Schema.optional(NonNegativeInt),
          unreadTags: Schema.optional(NonNegativeInt),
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromLinkedClients);

const MembersTool = Tool.make("t3_channel_members", {
  description: "A channel's members: list, invite or remove a thread by `threadId`, or leave.",
  parameters: Schema.Struct({
    channel: ChannelId,
    action: Schema.Literals(["list", "invite", "remove", "leave"]),
    threadId: Schema.optional(ThreadId),
    environment: Schema.optional(EnvironmentId).annotate({
      description: "Its linked environment, if not yours.",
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
