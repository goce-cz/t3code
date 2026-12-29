import {
  type AuthMcpClientAccess,
  AuthMcpClientAccess as AuthMcpClientAccessSchema,
} from "@t3tools/contracts/auth";
import {
  ChannelId,
  ChannelMessageId,
  EnvironmentId,
  isUnknownUnionMember,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChannelError,
  type ChannelFormerMember,
  type ChannelMarkReadInput,
  type ChannelMember,
  type ChannelMemberRef,
  type ChannelMessage,
  type ChannelMessagesPage,
  ChannelParticipant,
  type ChannelPin,
  type ChannelPostResult,
  type ChannelReaction,
  ChannelReactionKind,
  type ChannelRef,
  type ChannelReplyTo,
  type ChannelShell,
  type ChannelStreamEvent,
  type ChannelsStreamEvent,
  type ChannelSyncEnvelope,
  type ChannelSyncFiles,
  type ChannelSyncMirrored,
  ChannelSyncOp,
  type ChannelSyncOwned,
} from "@t3tools/contracts/channel";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { releaseClaimedAttachments } from "../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import {
  type AttachmentStorage,
  claimChannelAttachments,
  completeChannelAttachment,
  copyChannelAttachmentsForThread,
  discardPartialChannelAttachment,
  isChannelAttachmentId,
  readChannelAttachmentChunk,
  removeChannelAttachments,
  writeChannelAttachmentChunk,
} from "./channelAttachments.ts";
import {
  channelMentionTags,
  channelRecipient,
  normalizeChannelMentions,
} from "./channelMentions.ts";

/** Consecutive agent messages without one from the user before agents stop being woken. */
const FUSE_AGENT_MESSAGES = 20;
const PAGE_MESSAGES = 50;
const PAGE_BYTES = 64 * 1024;
const PENDING_MESSAGES = 200;
/** What an invite notice shows of the channel before the member joined. */
const INVITE_CONTEXT_MESSAGES = 10;
const INVITE_CONTEXT_CHARS = 20_000;
/** What a post that comes back unposted returns at most of the messages that arrived. */
const ARRIVED_CHARS = 30_000;
/** What one sync exchange carries per channel at most; the rest follows in the next. */
const SYNC_MESSAGES = 200;
const SYNC_BYTES = 512 * 1024;
const SYNC_OPS = 100;
/**
 * Attachment bytes one envelope carries (before base64): a large file takes several exchanges, a
 * backlog several more, and an exchange stays a few MiB that any proxy or tunnel passes quickly.
 */
const SYNC_FILE_BYTES = 2 * 1024 * 1024;
/** Files asked for in one envelope; the answer fills `SYNC_FILE_BYTES` from the first. */
const SYNC_FILE_WANTS = 16;
/** A received file whose size or hash is wrong is asked for again this many times in all. */
const SYNC_FILE_ATTEMPTS = 3;
/**
 * How long delivery to a thread here holds a message whose files are on their way, from when the
 * message arrived; after that it goes out saying they are not available.
 */
export const FILES_WAIT_MS = 30_000;

// Channel tables live in their own file: a fork-only migration in the main database's list
// would make that database unopenable by upstream builds. `user_version` counts these steps.
const SCHEMA_STEPS: ReadonlyArray<ReadonlyArray<string>> = [
  [
    `CREATE TABLE channels (
      channel_id TEXT PRIMARY KEY,
      owner_environment_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      permission_level TEXT NOT NULL,
      created_at TEXT NOT NULL,
      archived_at TEXT,
      last_seq INTEGER NOT NULL DEFAULT 0,
      latest_message_at TEXT,
      consecutive_agent_messages INTEGER NOT NULL DEFAULT 0,
      delivery_held INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      user_last_read_seq INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE channel_members (
      channel_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (channel_id, environment_id, thread_id)
    )`,
    `CREATE INDEX channel_members_by_thread ON channel_members (environment_id, thread_id)`,
    `CREATE TABLE channel_messages (
      channel_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      author_kind TEXT NOT NULL,
      author_environment_id TEXT,
      author_thread_id TEXT,
      text TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      tags_user INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      amended_text TEXT,
      amended_at TEXT,
      PRIMARY KEY (channel_id, seq)
    )`,
  ],
  // Who invited a member whose invite notice has not been delivered yet.
  [`ALTER TABLE channel_members ADD COLUMN invited_by_json TEXT`],
  // Channels shared with linked environments: see "Slice 5" in docs/proposals/channels-plan.md.
  [
    `ALTER TABLE channels ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE channels ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE channel_messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE channel_members ADD COLUMN synced_read_seq INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE channel_outbox (
      op_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      op_json TEXT NOT NULL
    )`,
    `CREATE INDEX channel_outbox_by_channel ON channel_outbox (channel_id, op_seq)`,
    `CREATE TABLE channel_peer_cursors (
      channel_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      after_seq INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT -1,
      ops_through INTEGER NOT NULL DEFAULT 0,
      ops_pending INTEGER NOT NULL DEFAULT 0,
      keep INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, environment_id)
    )`,
    `CREATE TABLE channel_peers (
      environment_id TEXT PRIMARY KEY,
      direction TEXT NOT NULL,
      session_id TEXT,
      access TEXT NOT NULL,
      seen_at TEXT NOT NULL
    )`,
  ],
  // Reactions on messages, and how far each member's own reactions were delivered to it.
  [
    `CREATE TABLE channel_reactions (
      reaction_id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reactor_key TEXT NOT NULL,
      reactor_kind TEXT NOT NULL,
      reactor_environment_id TEXT,
      reactor_thread_id TEXT,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (message_id, reactor_key, kind)
    )`,
    `CREATE INDEX channel_reactions_by_channel ON channel_reactions (channel_id, reaction_id)`,
    `ALTER TABLE channel_members ADD COLUMN reactions_delivered_id INTEGER NOT NULL DEFAULT 0`,
  ],
  // Threads that left a channel, so what they wrote keeps their names; one row per thread.
  [
    `CREATE TABLE channel_former_members (
      channel_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      left_at TEXT NOT NULL,
      reactions_delivered_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (channel_id, environment_id, thread_id)
    )`,
    `CREATE INDEX channel_former_members_by_thread
      ON channel_former_members (environment_id, thread_id)`,
  ],
  // Files posted with a message, and the linked environment holding them when it is not this one.
  [
    `ALTER TABLE channel_messages ADD COLUMN attachments_json TEXT`,
    `ALTER TABLE channel_messages ADD COLUMN attachments_on TEXT`,
  ],
  // Files coming from the linked environment that holds them; whether a peer exchanges files.
  [
    `ALTER TABLE channel_peers ADD COLUMN takes_files INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE channel_file_transfers (
      attachment_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      received_bytes INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'receiving',
      since TEXT NOT NULL
    )`,
    `CREATE INDEX channel_file_transfers_by_message ON channel_file_transfers (message_id)`,
    `CREATE INDEX channel_messages_by_files_holder ON channel_messages (attachments_on)
      WHERE attachments_on IS NOT NULL`,
  ],
  // Messages pinned to their channel, shared by everyone in it.
  [
    `CREATE TABLE channel_pins (
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      pinned_by_json TEXT NOT NULL,
      pinned_at TEXT NOT NULL,
      PRIMARY KEY (channel_id, message_id)
    )`,
  ],
  // Replies: the root of the thread a message answers, by id and seq.
  [
    `ALTER TABLE channel_messages ADD COLUMN reply_to TEXT`,
    `ALTER TABLE channel_messages ADD COLUMN reply_to_seq INTEGER`,
    `CREATE INDEX channel_messages_by_thread ON channel_messages (channel_id, reply_to)
      WHERE reply_to IS NOT NULL`,
  ],
  // The outside app a user message came through, when one posted it for the user.
  [`ALTER TABLE channel_messages ADD COLUMN via TEXT`],
];

type Actor = ChannelParticipant;
// The server only sends known frames; the wire unions also admit unknown ones for older clients.
type ChannelsEvent = Extract<ChannelsStreamEvent, { readonly type: string }>;
type ChannelEvent = Extract<ChannelStreamEvent, { readonly type: string }>;

/**
 * A linked environment channels are shared with, as one exchange reached it: `outgoing` when
 * this environment holds the link (access is what the peer granted), `incoming` when the peer
 * holds a session here (access is that session's ceiling).
 */
export interface ChannelPeer {
  readonly environmentId: EnvironmentId;
  readonly direction: "incoming" | "outgoing";
  readonly sessionId?: string | undefined;
  readonly access: AuthMcpClientAccess;
}

export interface ChannelSyncRefusal {
  readonly channelId: ChannelId;
  readonly reason: string;
}

/** What an envelope from a peer leaves for this side's next envelope to it. */
export interface ChannelSyncCarry {
  readonly refused: ReadonlyArray<ChannelSyncRefusal>;
  /** Files the peer asked for; undefined when it does not exchange files (an older build). */
  readonly wants: ChannelSyncFiles["wants"] | undefined;
}

/** A link holder's first envelope: it offers files until the answer shows the peer takes none. */
export const initialSyncCarry: ChannelSyncCarry = { refused: [], wants: [] };

export class ChannelService extends Context.Service<
  ChannelService,
  {
    readonly subscribeChannels: () => Stream.Stream<ChannelsEvent, ChannelError>;
    /** Recent messages and the members, then what changes; ends when the channel is deleted. */
    readonly subscribeChannel: (channel: ChannelRef) => Stream.Stream<ChannelEvent, ChannelError>;
    /** Messages before `before`, newest page first. */
    readonly history: (
      channel: ChannelRef,
      before: number,
    ) => Effect.Effect<ChannelMessagesPage, ChannelError>;
    /**
     * An agent's channel takes its thread's runtime mode; the user names the mode. Owned by a
     * linked environment, it starts here as a mirror that the owner confirms at the next sync.
     */
    readonly create: (
      actor: Actor,
      input: {
        readonly ownerEnvironmentId: EnvironmentId;
        readonly name: string;
        readonly description: string;
        readonly permissionLevel?: RuntimeMode | undefined;
      },
    ) => Effect.Effect<ChannelShell, ChannelError>;
    /**
     * On a mirror the post is queued for the owner and comes back `pending`. Uploads among the
     * attachments are claimed for the channel; their bytes stay on this environment.
     */
    readonly post: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        readonly text: string;
        readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
        /** Pins the new message; on a mirror the owner pins it when it accepts the post. */
        readonly pin?: boolean | undefined;
        /**
         * Posts a reply in the thread of this message, by id or by seq: its own, or its root's
         * when it is itself a reply. A withdrawn root takes no replies.
         */
        readonly replyTo?: ChannelMessageId | number | undefined;
        /**
         * With the user as actor: the outside app posting for them. It counts toward the fuse like
         * an agent's message and leaves the user's read marker where it was.
         */
        readonly via?: string | undefined;
      },
    ) => Effect.Effect<ChannelPostResult, ChannelError>;
    /**
     * Only the author amends; the original text stays. The tags follow the amended text, but an
     * amendment wakes no one: delivery follows posts only.
     */
    /**
     * An agent's post with its reaction and pins, unless others' messages it was not given arrived
     * where it posts (see "Talking over each other" in docs/proposals/channels.md). Then nothing is
     * applied, and those messages come back and count as delivered.
     */
    readonly memberPost: (
      member: ChannelMemberRef,
      input: {
        readonly channel: ChannelRef;
        readonly text: string;
        readonly pin?: boolean | undefined;
        readonly replyTo?: ChannelMessageId | number | undefined;
        /** Applied with the post, or not at all when it comes back. */
        readonly react?:
          | {
              readonly message: ChannelMessageId | number;
              readonly kind: ChannelReactionKind;
              readonly remove?: boolean | undefined;
            }
          | undefined;
        readonly pins?:
          | ReadonlyArray<{ readonly message: ChannelMessageId | number; readonly pinned: boolean }>
          | undefined;
      },
    ) => Effect.Effect<ChannelPostResult | ArrivedWhilePosting, ChannelError>;
    readonly amend: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        readonly messageId: ChannelMessageId;
        readonly text: string;
        /** An outside app amends only the user's messages it posted itself. */
        readonly via?: string | undefined;
      },
    ) => Effect.Effect<ChannelMessage, ChannelError>;
    /**
     * Adds or removes the actor's own reaction of `kind`; members only, like posting. An agent's
     * reaction counts toward the fuse like its message, the user's resets it. Delivery tells only
     * the message's author, and only of reactions added by others.
     */
    readonly react: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        /** The message by id, or by its seq as deliveries show it. */
        readonly message: ChannelMessageId | number;
        readonly kind: ChannelReactionKind;
        readonly remove?: boolean | undefined;
      },
    ) => Effect.Effect<void, ChannelError>;
    /**
     * Pins a message to the channel or unpins it; members and the user, any message. It wakes no
     * one and does not count toward the fuse. Withdrawing a message drops its pin.
     */
    readonly pinMessage: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        /** The message by id, or by its seq as deliveries show it. */
        readonly message: ChannelMessageId | number;
        readonly pinned: boolean;
      },
    ) => Effect.Effect<void, ChannelError>;
    readonly update: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        readonly name?: string | undefined;
        readonly description?: string | undefined;
      },
    ) => Effect.Effect<ChannelShell, ChannelError>;
    readonly setArchived: (
      actor: Actor,
      input: { readonly channel: ChannelRef; readonly archived: boolean },
    ) => Effect.Effect<void, ChannelError>;
    /**
     * A thread here must run in the channel's permission level. A thread on a linked environment
     * is checked there, when the channel reaches it. Inviting a member again is a no-op.
     */
    readonly inviteMember: (
      actor: Actor,
      input: { readonly channel: ChannelRef; readonly member: ChannelMemberRef },
    ) => Effect.Effect<ChannelMember, ChannelError>;
    /** An agent removing itself leaves. */
    readonly removeMember: (
      actor: Actor,
      input: { readonly channel: ChannelRef; readonly member: ChannelMemberRef },
    ) => Effect.Effect<void, ChannelError>;
    readonly setMuted: (channel: ChannelRef, muted: boolean) => Effect.Effect<void, ChannelError>;
    readonly setPinned: (channel: ChannelRef, pinned: boolean) => Effect.Effect<void, ChannelError>;
    /** On a mirror, forgets the copy here; the owner keeps the channel. */
    readonly delete: (channel: ChannelRef) => Effect.Effect<void, ChannelError>;
    /** Moves the user's read marker, backwards too. */
    readonly markRead: (input: ChannelMarkReadInput) => Effect.Effect<void, ChannelError>;
    /** Moves the user's read marker back to just before the latest message from someone else. */
    readonly markUnread: (channel: ChannelRef) => Effect.Effect<void, ChannelError>;
    /** Moves a member's read marker forward once messages entered its context. */
    readonly advanceReadMarker: (input: {
      readonly channel: ChannelRef;
      readonly member: ChannelMemberRef;
      readonly lastReadSeq: number;
    }) => Effect.Effect<void, ChannelError>;
    readonly releaseHold: (channel: ChannelRef) => Effect.Effect<void, ChannelError>;
    /** Channels whose members may have something new to deliver: posts, invites, releases. */
    readonly deliveryTriggers: Stream.Stream<ChannelId>;
    /**
     * Messages from agents that tag the user, muted channels included and archived ones not, from
     * the moment this subscribes; the stream follows the scope.
     */
    readonly userMentions: Effect.Effect<
      Stream.Stream<{
        readonly channel: ChannelRef & { readonly name: string };
        readonly message: ChannelMessage;
      }>,
      never,
      Scope.Scope
    >;
    readonly memberRefs: (
      channelId?: ChannelId,
    ) => Effect.Effect<ReadonlyArray<ChannelMemberRef>, ChannelError>;
    /** Every channel of the member, with what it has not received yet, oldest first. */
    readonly pendingDelivery: (
      member: ChannelMemberRef,
    ) => Effect.Effect<ReadonlyArray<PendingChannelDelivery>, ChannelError>;
    /**
     * Moves read markers and reaction cursors forward and clears delivered invite notices, in one
     * transaction.
     */
    readonly recordDelivery: (
      member: ChannelMemberRef,
      delivered: ReadonlyArray<{
        readonly channelId: ChannelId;
        readonly throughSeq: number;
        readonly invite: boolean;
        readonly reactionsThrough?: number | undefined;
      }>,
    ) => Effect.Effect<void, ChannelError>;
    /**
     * The thread's own copies of channel files for the message `key` delivers, which the thread
     * may delete with itself. Files this environment does not hold are left out.
     */
    readonly copyAttachmentsForThread: (
      threadId: ThreadId,
      key: string,
      attachments: ReadonlyArray<ChatAttachment>,
    ) => Effect.Effect<ReadonlyArray<ChatAttachment>>;
    /** Keeps a thread's new title on its memberships here, so it outlives the thread. */
    readonly refreshMemberTitle: (
      member: ChannelMemberRef,
      title: string,
    ) => Effect.Effect<void, ChannelError>;
    /** Removes the thread from its channels; with `keepLevel`, only from those of another level. */
    readonly removeThreadMemberships: (
      member: ChannelMemberRef,
      keepLevel?: RuntimeMode,
    ) => Effect.Effect<ReadonlyArray<ChannelId>, ChannelError>;
    /** Every channel here, owned or mirrored, as the user's list shows it. */
    readonly list: () => Effect.Effect<ReadonlyArray<ChannelShell>, ChannelError>;
    /** The channels an agent is in, with what it has not read yet. */
    readonly memberChannels: (
      member: ChannelMemberRef,
    ) => Effect.Effect<ReadonlyArray<MemberChannel>, ChannelError>;
    /**
     * What a member reads: messages after its marker (`unread`), before `before`, or the newest;
     * or one thread (`thread`: a seq in it), the root and its newest replies. No marker moves. No
     * member: the user reading through an outside app, in any channel, with `lastReadSeq` 0.
     */
    readonly memberRead: (
      member: ChannelMemberRef | undefined,
      input: {
        readonly channel: ChannelRef;
        readonly unread?: boolean | undefined;
        readonly before?: number | undefined;
        readonly thread?: number | undefined;
      },
    ) => Effect.Effect<MemberReadPage, ChannelError>;
    /** The two halves of a sync exchange with a linked environment; see `ChannelSync.ts`. */
    readonly sync: {
      /**
       * What `peer` lacks: owned channels it mirrors, this mirror's queued changes, the files it
       * asked for and the files this side wants from it.
       */
      readonly prepare: (
        peer: ChannelPeer,
        carry: ChannelSyncCarry,
      ) => Effect.Effect<
        { readonly envelope: ChannelSyncEnvelope; readonly content: boolean },
        ChannelError
      >;
      /** Applies what `peer` sent. Replaying an envelope changes nothing. */
      readonly receive: (
        peer: ChannelPeer,
        envelope: ChannelSyncEnvelope,
      ) => Effect.Effect<
        { readonly carry: ChannelSyncCarry; readonly content: boolean },
        ChannelError
      >;
      /** Subscribes now; the inner effect completes at the next change to channels here. */
      readonly nextChange: Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
    };
  }
>()("t3/channels/ChannelService") {}

/** Messages a member's post was held back for, with what their lines need to name things. */
export interface ArrivedWhilePosting {
  readonly notPosted: true;
  readonly member: ChannelMemberRef;
  /** Oldest first. */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** The replies' whole threads by root id. */
  readonly threads: ReadonlyMap<string, ReadonlyArray<ChannelMessage>>;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  /** More arrived than these; delivery brings the rest. */
  readonly more: boolean;
}

export interface MemberChannel {
  readonly shell: ChannelShell;
  readonly lastReadSeq: number;
  /** Messages from others after the member's read marker. */
  readonly unreadCount: number;
  /** Of those, the ones that tag the member. */
  readonly unreadTagCount: number;
}

export interface PendingChannelDelivery {
  readonly channel: ChannelRef;
  readonly name: string;
  readonly description: string;
  readonly deliveryHeld: boolean;
  readonly permissionLevel: RuntimeMode;
  readonly joinedAt: string;
  readonly lastReadSeq: number;
  /** Who invited the member, while its invite notice is undelivered. */
  readonly invitedBy: ChannelParticipant | null;
  /** With an undelivered invite: the last messages before the member joined, oldest first. */
  readonly earlier: ReadonlyArray<ChannelMessage>;
  /** How many messages preceded the member's joining; a mirror may hold fewer. */
  readonly earlierCount: number;
  /** The agent members, the receiving one included. */
  readonly members: ReadonlyArray<ChannelMember>;
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  /** After the read marker, oldest first, at most `PENDING_MESSAGES`. */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** More messages exist after `messages`. */
  readonly more: boolean;
  /** Where the member's reaction cursor stood. */
  readonly reactionsDeliveredId: number;
  /** Reactions by others on the member's own messages after that cursor, oldest first. */
  readonly reactions: ReadonlyArray<PendingReaction>;
  /**
   * Messages among `messages` whose files are on their way here, with the time (epoch ms) until
   * which delivery waits for them.
   */
  readonly awaitingFiles: ReadonlyMap<string, number>;
  /**
   * The threads of the replies among `messages` and `earlier`, by root id: the root (when this
   * environment holds it) then every reply, oldest first.
   */
  readonly threads: ReadonlyMap<string, ReadonlyArray<ChannelMessage>>;
}

export interface PendingReaction {
  readonly reactionId: number;
  readonly kind: ChannelReactionKind;
  readonly reactor: ChannelParticipant;
  readonly messageId: ChannelMessageId;
  /** The message's current text: its amendment when amended. */
  readonly messageText: string;
}

export interface MemberReadPage extends ChannelMessagesPage {
  readonly name: string;
  readonly description: string;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  /** The channel's pinned messages, newest pin first. */
  readonly pins: ReadonlyArray<ChannelPin>;
  /** The member's read marker before this read. */
  readonly lastReadSeq: number;
  /** Messages newer than this page exist. */
  readonly more: boolean;
}

type ChannelChange =
  | { readonly _tag: "shell"; readonly channelId: ChannelId }
  | {
      readonly _tag: "deleted";
      readonly channelId: ChannelId;
      readonly ownerEnvironmentId: EnvironmentId;
      /** Its files on this environment, removed once the deletion committed. */
      readonly attachments: ReadonlyArray<ChatAttachment>;
    }
  | { readonly _tag: "event"; readonly channelId: ChannelId; readonly event: ChannelEvent }
  // Only wakes sync: a mirror queued something for its owner.
  | { readonly _tag: "sync" }
  // A message's files arrived from the environment that holds them: delivery may go on.
  | { readonly _tag: "files"; readonly channelId: ChannelId };

interface ShellRow {
  readonly channelId: string;
  readonly ownerEnvironmentId: string;
  readonly name: string;
  readonly description: string;
  readonly permissionLevel: string;
  readonly muted: number;
  readonly pinned: number;
  readonly archivedAt: string | null;
  readonly latestMessageAt: string | null;
  readonly deliveryHeld: number;
  readonly createdAt: string;
  readonly memberCount: number;
  readonly unreadCount: number;
  readonly unreadTagCount: number;
}

interface ChannelRow {
  readonly ownerEnvironmentId: string;
  readonly lastSeq: number;
  readonly permissionLevel: string;
  readonly consecutiveAgentMessages: number;
  readonly deliveryHeld: number;
}

interface MessageRow {
  readonly id: string;
  readonly seq: number;
  readonly authorKind: string;
  readonly authorEnvironmentId: string | null;
  readonly authorThreadId: string | null;
  readonly text: string;
  readonly tagsJson: string;
  readonly createdAt: string;
  readonly amendedText: string | null;
  readonly amendedAt: string | null;
  readonly attachmentsJson: string | null;
  readonly attachmentsOn: string | null;
  readonly replyTo: string | null;
  readonly replyToSeq: number | null;
  readonly via: string | null;
}

interface MemberRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly lastReadSeq: number;
}

interface FormerMemberRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly leftAt: string;
}

const toFormerMember = (row: FormerMemberRow): ChannelFormerMember => ({
  ...memberRef(row),
  title: row.title,
  leftAt: row.leftAt,
});

interface ReactionRow {
  readonly reactionId: number;
  readonly messageId: string;
  readonly reactorKind: string;
  readonly reactorEnvironmentId: string | null;
  readonly reactorThreadId: string | null;
  readonly kind: string;
  readonly createdAt: string;
}

const reactionColumns = `reaction_id AS "reactionId", message_id AS "messageId",
  reactor_kind AS "reactorKind", reactor_environment_id AS "reactorEnvironmentId",
  reactor_thread_id AS "reactorThreadId", kind, created_at AS "createdAt"`;

const isReactionKind = (kind: string): kind is ChannelReactionKind =>
  (ChannelReactionKind.literals as ReadonlyArray<string>).includes(kind);

const reactorOf = (row: ReactionRow): ChannelParticipant =>
  row.reactorKind === "user"
    ? { kind: "user" }
    : {
        kind: "agent",
        environmentId: EnvironmentId.make(row.reactorEnvironmentId ?? ""),
        threadId: ThreadId.make(row.reactorThreadId ?? ""),
      };

const reactorKey = (participant: ChannelParticipant) =>
  participant.kind === "user" ? "user" : memberKey(participant);

/** Rows of one message's reactions grouped by kind, in the kinds' fixed order. */
const groupReactions = (rows: ReadonlyArray<ReactionRow>) =>
  ChannelReactionKind.literals.flatMap((kind) => {
    const of = rows.filter((row) => row.kind === kind);
    return of.length === 0 ? [] : [{ kind, rows: of }];
  });

/** Whether a reaction reached its message's author; undefined where this environment cannot tell. */
type ReactionDelivery = (row: ReactionRow) => boolean | undefined;

const toReactions = (
  rows: ReadonlyArray<ReactionRow>,
  delivered?: ReactionDelivery,
): ReadonlyArray<ChannelReaction> =>
  groupReactions(rows).map(({ kind, rows: of }) => ({
    kind,
    by: of.map((row) => {
      const reactor = reactorOf(row);
      const reached = delivered?.(row);
      return reached === undefined ? reactor : { ...reactor, delivered: reached };
    }),
  }));

const decodeRuntimeMode = Schema.decodeUnknownEffect(RuntimeMode);
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccessSchema);
const TagsJson = Schema.fromJsonString(Schema.Array(ChannelParticipant));
const decodeTags = Schema.decodeUnknownEffect(TagsJson);
const encodeTags = Schema.encodeEffect(TagsJson);
const ParticipantJson = Schema.fromJsonString(ChannelParticipant);
const decodeParticipant = Schema.decodeUnknownEffect(ParticipantJson);
const encodeParticipant = Schema.encodeEffect(ParticipantJson);
const encodeIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const AttachmentsJson = Schema.fromJsonString(Schema.Array(ChatAttachment));
const decodeAttachments = Schema.decodeUnknownEffect(AttachmentsJson);
const encodeAttachments = Schema.encodeEffect(AttachmentsJson);
const OpJson = Schema.fromJsonString(ChannelSyncOp);
const decodeOp = Schema.decodeUnknownEffect(OpJson);
const encodeOp = Schema.encodeEffect(OpJson);

/** What a client's pins list shows changes with any of these. */
const pinsKey = (pins: ReadonlyArray<ChannelPin>) =>
  pins.map((pin) => `${pin.message.id}\u0000${pin.pinnedAt}`).join("\u0001");

const carriesFiles = (files: ChannelSyncFiles) =>
  files.wants.length > 0 || files.chunks.length > 0 || files.missing.length > 0;

const fail = (message: string, extra?: { channelId?: ChannelId; cause?: unknown }) =>
  new ChannelError({ message, ...extra });

const sameMember = (left: ChannelMemberRef, right: ChannelMemberRef) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

const memberRef = (row: { environmentId: string; threadId: string }): ChannelMemberRef => ({
  environmentId: EnvironmentId.make(row.environmentId),
  threadId: ThreadId.make(row.threadId),
});

const memberKey = (member: { environmentId: string; threadId: string }) =>
  `${member.environmentId}\u0000${member.threadId}`;

const accessRank: Record<AuthMcpClientAccess, number> = {
  "read-only": -1,
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** A channel may be shared over a link only at or below the link's approved access. */
const levelWithin = (level: string, access: AuthMcpClientAccess) =>
  accessRank[level as RuntimeMode] !== undefined &&
  accessRank[level as RuntimeMode] <= accessRank[access];

const aboveLink = (level: string, access: AuthMcpClientAccess) =>
  `The channel is for ${level} threads, above the ${access} access of the link to that environment.`;

/**
 * Why a thread here may not be in a channel shared with `peer`, if it may not. Work a fenced link
 * started reaches others only over that link, and a fenced link reaches only its own work.
 */
const fenceRefusal = (
  thread: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin">,
  peer: ChannelPeer,
): string | undefined => {
  const origin = thread.linkOrigin;
  const fenced = origin !== undefined && linkOriginIsFenced(origin);
  if (peer.direction === "outgoing") {
    return fenced
      ? `Thread ${thread.id} was started from ${origin.label} through a linked environment, so it may not take part in channels shared over this environment's own links.`
      : undefined;
  }
  if (origin?.sessionId === peer.sessionId) return undefined;
  if (peer.access !== "full-access") {
    return `This channel is shared over a link paired below full access, which reaches only threads it started here; thread ${thread.id} is not one of them.`;
  }
  return fenced
    ? `Thread ${thread.id} was started from ${origin.label} through a linked environment, so it may join only channels shared over that link.`
    : undefined;
};

const openDatabase = Effect.fn("ChannelService.openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(
    NodeSqliteClient.layer({
      filename,
      writerWorker: true,
      spanAttributes: { "db.name": "channels.sqlite", "service.name": "t3code-server" },
    }),
  );
  // Held here and never provided as the ambient SqlClient, so nothing else writes to this file.
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  const [row] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
  const version = row?.user_version ?? 0;
  if (version > SCHEMA_STEPS.length) {
    return yield* fail(
      `The channels database was written by a newer T3 Code build (schema ${version}, this build knows ${SCHEMA_STEPS.length}).`,
    );
  }
  for (let step = version; step < SCHEMA_STEPS.length; step++) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const statement of SCHEMA_STEPS[step] ?? []) yield* sql.unsafe(statement);
        yield* sql.unsafe(`PRAGMA user_version = ${step + 1}`);
      }),
    );
  }
  return sql;
});

const makeWithFilename = Effect.fn("ChannelService.make")(function* (
  filename: string,
  storage: Option.Option<Context.Context<AttachmentStorage>>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const localEnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const opened = yield* openDatabase(filename).pipe(
    Effect.mapError((cause) =>
      cause._tag === "ChannelError"
        ? cause
        : fail("Could not open the channels database.", { cause }),
    ),
    Effect.tapError((error) => Effect.logError("Channels are unavailable", error)),
    Effect.result,
  );
  // A damaged channels file disables channels, not the server.
  const database = Effect.fromResult(opened);
  const changes = yield* PubSub.unbounded<ChannelChange>();
  const publish = (items: ReadonlyArray<ChannelChange>) =>
    PubSub.publishAll(changes, items).pipe(Effect.asVoid);

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const withStorage = <A, E>(
    effect: Effect.Effect<A, E, AttachmentStorage>,
  ): Effect.Effect<A, E | ChannelError> =>
    Option.match(storage, {
      onNone: () => Effect.fail(fail("This server does not store channel attachments.")),
      onSome: (context) => Effect.provide(effect, context),
    });

  const storageError =
    (message: string, channelId?: ChannelId) =>
    <A, R>(
      effect: Effect.Effect<A, ChannelError | SqlError.SqlError | Schema.SchemaError, R>,
    ): Effect.Effect<A, ChannelError, R> =>
      effect.pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(fail(message, { ...(channelId ? { channelId } : {}), cause })),
          SchemaError: (cause) =>
            Effect.fail(fail(message, { ...(channelId ? { channelId } : {}), cause })),
        }),
      );

  /** Runs `write` in one transaction and tells subscribers only after it committed. */
  const commit = Effect.fn("ChannelService.commit")(function* <A, R>(
    message: string,
    channelId: ChannelId | undefined,
    write: (
      sql: SqlClient.SqlClient,
    ) => Effect.Effect<
      { readonly result: A; readonly changes: ReadonlyArray<ChannelChange> },
      ChannelError | SqlError.SqlError | Schema.SchemaError,
      R
    >,
  ) {
    const sql = yield* database;
    const committed = yield* sql.withTransaction(write(sql)).pipe(
      storageError(message, channelId),
      Effect.tap((value) => publish(value.changes)),
    );
    const removed = committed.changes.flatMap((change) =>
      change._tag === "deleted" ? change.attachments : [],
    );
    if (removed.length > 0) {
      yield* withStorage(removeChannelAttachments(removed)).pipe(Effect.ignore);
    }
    return committed.result;
  }, Effect.uninterruptible);

  /**
   * The channel a ref names. Ids are unique across environments, so a server finds a mirrored
   * channel by id; a client may address it by its owner or by this server.
   */
  const resolveChannel = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, ref: ChannelRef) {
    const [row] = yield* sql<{ readonly ownerEnvironmentId: string }>`
      SELECT owner_environment_id AS "ownerEnvironmentId" FROM channels
      WHERE channel_id = ${ref.channelId}
    `;
    if (
      row === undefined ||
      (ref.ownerEnvironmentId !== row.ownerEnvironmentId &&
        ref.ownerEnvironmentId !== localEnvironmentId)
    ) {
      return yield* fail(`No channel has id ${ref.channelId}.`, { channelId: ref.channelId });
    }
    const owner = EnvironmentId.make(row.ownerEnvironmentId);
    return { owner, owned: owner === localEnvironmentId };
  });

  const ownedElsewhere = (owner: EnvironmentId, channelId: ChannelId, what: string) =>
    fail(`This channel is owned by environment ${owner}; ${what} there.`, { channelId });

  // The helpers below run inside an operation's span (and per row); their sqlite spans suffice.
  const requireLocalThread = Effect.fnUntraced(function* (member: ChannelMemberRef) {
    if (member.environmentId !== localEnvironmentId) {
      return yield* fail(`Thread ${member.threadId} is not on this environment.`);
    }
    const shell = yield* threads
      .getThreadShell(member.threadId)
      .pipe(Effect.mapError((cause) => fail("Could not read the thread.", { cause })));
    if (shell === null) return yield* fail(`No thread has id ${member.threadId}.`);
    return shell;
  });

  const readChannelRow = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
  ) {
    const [row] = yield* sql<ChannelRow>`
      SELECT owner_environment_id AS "ownerEnvironmentId", last_seq AS "lastSeq",
        permission_level AS "permissionLevel",
        consecutive_agent_messages AS "consecutiveAgentMessages", delivery_held AS "deliveryHeld"
      FROM channels WHERE channel_id = ${channelId}
    `;
    if (row === undefined) return yield* fail(`No channel has id ${channelId}.`, { channelId });
    return row;
  });

  /** An owned channel changed in a way its mirrors must see. */
  const touch = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, channelId: ChannelId) {
    const [row] = yield* sql<{ readonly revision: number }>`
      UPDATE channels SET revision = revision + 1
      WHERE channel_id = ${channelId} AND owner_environment_id = ${localEnvironmentId}
      RETURNING revision
    `;
    return row?.revision ?? 0;
  });

  /** Queues a change on a mirror for its owner. */
  const enqueue = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    op: ChannelSyncOp,
  ) {
    const json = yield* encodeOp(op);
    yield* sql`INSERT INTO channel_outbox (channel_id, op_json) VALUES (${channelId}, ${json})`;
  });

  const readPeer = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, environmentId: string) {
    const [row] = yield* sql<{
      readonly direction: string;
      readonly sessionId: string | null;
      readonly access: string;
    }>`
      SELECT direction, session_id AS "sessionId", access FROM channel_peers
      WHERE environment_id = ${environmentId}
    `;
    if (row === undefined) return undefined;
    return {
      environmentId: EnvironmentId.make(environmentId),
      direction: row.direction === "outgoing" ? "outgoing" : "incoming",
      ...(row.sessionId === null ? {} : { sessionId: row.sessionId }),
      access: yield* decodeAccess(row.access),
    } satisfies ChannelPeer;
  });

  /** The environments a channel here is shared with: its owner, or its members' environments. */
  const channelPeers = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    owner: EnvironmentId,
  ) {
    const environments =
      owner === localEnvironmentId
        ? (yield* sql<{ readonly environmentId: string }>`
            SELECT DISTINCT environment_id AS "environmentId" FROM channel_members
            WHERE channel_id = ${channelId} AND environment_id <> ${localEnvironmentId}
          `).map((row) => row.environmentId)
        : [owner];
    const peers: Array<ChannelPeer> = [];
    for (const environmentId of environments) {
      const peer = yield* readPeer(sql, environmentId);
      if (peer === undefined) {
        return yield* fail(
          `Environment ${environmentId} has not exchanged channels with this one yet. Both must run a version with channel sync and be linked, in either direction.`,
          { channelId },
        );
      }
      peers.push(peer);
    }
    return peers;
  });

  /** The link rules for a thread here joining a channel shared with other environments. */
  const assertLinksAllow = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    owner: EnvironmentId,
    level: string,
    thread: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin">,
  ) {
    for (const peer of yield* channelPeers(sql, channelId, owner)) {
      if (!levelWithin(level, peer.access)) {
        return yield* fail(aboveLink(level, peer.access), { channelId });
      }
      const refusal = fenceRefusal(thread, peer);
      if (refusal !== undefined) return yield* fail(refusal, { channelId });
    }
  });

  /** Sharing a channel with `peer` must not reach threads here its link may not reach. */
  const assertLocalMembersAllow = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    peer: ChannelPeer,
  ) {
    for (const member of yield* readMembers(sql, channelId)) {
      if (member.environmentId !== localEnvironmentId) continue;
      const thread = yield* threads
        .getThreadShell(ThreadId.make(member.threadId))
        .pipe(Effect.orElseSucceed(() => null));
      const refusal = thread === null ? undefined : fenceRefusal(thread, peer);
      if (refusal !== undefined) return yield* fail(refusal, { channelId });
    }
  });

  const isMember = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    member: ChannelMemberRef,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM channel_members
      WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
        AND thread_id = ${member.threadId}
    `;
    return rows.length > 0;
  });

  const requireActorMember = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    actor: Actor,
  ) {
    if (actor.kind === "user") return;
    if (!(yield* isMember(sql, channelId, actor))) {
      return yield* fail("Only members of the channel can do this.", { channelId });
    }
  });

  /** The text with its mentions as tokens, and who they tag among the current members. */
  const mentionsOf = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    author: Actor,
    written: string,
  ) {
    const members = (yield* readMembers(sql, channelId)).map(memberRef);
    const text = normalizeChannelMentions(
      written,
      members.map((member) => member.threadId),
    );
    // `<@here>` skips settled threads; only a thread's own environment knows, so members
    // elsewhere are tagged by their environment when it delivers.
    const awake = new Set<string>();
    if (text.includes("<@here>")) {
      for (const member of members) {
        if (member.environmentId !== localEnvironmentId) continue;
        const shell = yield* threads
          .getThreadShell(member.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell !== null && shell.archivedAt === null && shell.settledOverride !== "settled") {
          awake.add(member.threadId);
        }
      }
    }
    const tags = channelMentionTags(
      text,
      author,
      members,
      (member) => member.environmentId === localEnvironmentId && awake.has(member.threadId),
    );
    return { text, tags, tagsJson: yield* encodeTags(tags) };
  });

  const toShell = Effect.fnUntraced(function* (row: ShellRow) {
    return {
      ownerEnvironmentId: EnvironmentId.make(row.ownerEnvironmentId),
      channelId: ChannelId.make(row.channelId),
      name: row.name,
      description: row.description,
      permissionLevel: yield* decodeRuntimeMode(row.permissionLevel),
      memberCount: row.memberCount,
      muted: row.muted === 1,
      pinned: row.pinned === 1,
      archived: row.archivedAt !== null,
      unreadCount: row.unreadCount,
      unreadTagCount: row.unreadTagCount,
      latestMessageAt: row.latestMessageAt,
      deliveryHeld: row.deliveryHeld === 1,
      createdAt: row.createdAt,
    } satisfies ChannelShell;
  });

  const readShells = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, channelId?: ChannelId) {
    const rows = yield* sql<ShellRow>`
      SELECT c.channel_id AS "channelId", c.owner_environment_id AS "ownerEnvironmentId",
        c.name, c.description, c.permission_level AS "permissionLevel", c.muted, c.pinned,
        c.archived_at AS "archivedAt", c.latest_message_at AS "latestMessageAt",
        c.delivery_held AS "deliveryHeld", c.created_at AS "createdAt",
        (SELECT COUNT(*) FROM channel_members m WHERE m.channel_id = c.channel_id) AS "memberCount",
        (SELECT COUNT(*) FROM channel_messages x
          WHERE x.channel_id = c.channel_id AND x.seq > c.user_last_read_seq
            AND x.author_kind <> 'user') AS "unreadCount",
        (SELECT COUNT(*) FROM channel_messages x
          WHERE x.channel_id = c.channel_id AND x.seq > c.user_last_read_seq
            AND x.author_kind <> 'user' AND x.tags_user = 1) AS "unreadTagCount"
      FROM channels c
      ${channelId === undefined ? sql.literal("") : sql`WHERE c.channel_id = ${channelId}`}
      ORDER BY c.created_at, c.channel_id
    `.pipe(NodeSqliteClient.readOnly);
    return yield* Effect.forEach(rows, toShell);
  });

  const readShell = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, channelId: ChannelId) {
    const [shell] = yield* readShells(sql, channelId);
    return shell;
  });

  const toMessage = Effect.fnUntraced(function* (row: MessageRow) {
    const author: ChannelParticipant =
      row.authorKind === "user"
        ? { kind: "user" }
        : {
            kind: "agent",
            ...memberRef({
              environmentId: row.authorEnvironmentId ?? "",
              threadId: row.authorThreadId ?? "",
            }),
          };
    return {
      id: ChannelMessageId.make(row.id),
      seq: row.seq,
      author,
      text: row.text,
      tags: yield* decodeTags(row.tagsJson),
      createdAt: row.createdAt,
      ...(row.amendedAt === null
        ? {}
        : { amendment: { text: row.amendedText ?? "", amendedAt: row.amendedAt } }),
      ...(row.attachmentsJson === null
        ? {}
        : { attachments: yield* decodeAttachments(row.attachmentsJson) }),
      ...(row.attachmentsOn === null
        ? {}
        : { attachmentsElsewhere: EnvironmentId.make(row.attachmentsOn) }),
      ...(row.replyTo === null
        ? {}
        : { replyTo: { id: ChannelMessageId.make(row.replyTo), seq: row.replyToSeq ?? 0 } }),
      ...(row.via === null ? {} : { via: row.via }),
    } satisfies ChannelMessage;
  });

  const messageColumns = `message_id AS "id", seq, author_kind AS "authorKind",
    author_environment_id AS "authorEnvironmentId", author_thread_id AS "authorThreadId", text,
    tags_json AS "tagsJson", created_at AS "createdAt", amended_text AS "amendedText",
    amended_at AS "amendedAt", attachments_json AS "attachmentsJson",
    attachments_on AS "attachmentsOn", reply_to AS "replyTo", reply_to_seq AS "replyToSeq", via`;

  const readReactionRows = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messageIds: ReadonlyArray<string>,
  ) {
    if (messageIds.length === 0) return [];
    const ids = yield* encodeIds(messageIds);
    return yield* sql<ReactionRow>`
      SELECT ${sql.literal(reactionColumns)} FROM channel_reactions
      WHERE channel_id = ${channelId}
        AND message_id IN (SELECT value FROM json_each(${ids}))
      ORDER BY created_at, reaction_id
    `.pipe(NodeSqliteClient.readOnly);
  });

  const reactionRowsByMessage = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messageIds: ReadonlyArray<string>,
  ) {
    const byMessage = new Map<string, Array<ReactionRow>>();
    for (const row of yield* readReactionRows(sql, channelId, messageIds)) {
      const held = byMessage.get(row.messageId);
      if (held) held.push(row);
      else byMessage.set(row.messageId, [row]);
    }
    return byMessage;
  });

  /** The messages with their reactions. */
  const withReactions = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messages: ReadonlyArray<ChannelMessage>,
  ) {
    const byMessage = yield* reactionRowsByMessage(
      sql,
      channelId,
      messages.map((message) => message.id),
    );
    if (byMessage.size === 0) return messages;
    const delivery = yield* reactionDelivery(sql, channelId);
    return messages.map((message): ChannelMessage => {
      const rows = byMessage.get(message.id);
      return rows === undefined
        ? message
        : { ...message, reactions: toReactions(rows, delivery(message.author)) };
    });
  });

  /** The newest messages before `before`, bounded by count and by bytes before decoding. */
  const readPage = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    before: number,
  ) {
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM (
        SELECT *, SUM(length(CAST(text AS BLOB)) + COALESCE(length(CAST(amended_text AS BLOB)), 0)
            + length(tags_json) + COALESCE(length(attachments_json), 0)) OVER (ORDER BY seq DESC) AS running_bytes
        FROM (
          SELECT * FROM channel_messages WHERE channel_id = ${channelId} AND seq < ${before}
          ORDER BY seq DESC LIMIT ${PAGE_MESSAGES}
        )
      )
      WHERE running_bytes <= ${PAGE_BYTES} OR seq = (
        SELECT MAX(seq) FROM channel_messages WHERE channel_id = ${channelId} AND seq < ${before}
      )
      ORDER BY seq
    `.pipe(NodeSqliteClient.readOnly);
    const messages = yield* withReactions(sql, channelId, yield* Effect.forEach(rows, toMessage));
    // Seqs run 1, 2, 3, ... with no gaps, so the oldest one loaded says whether more exist.
    const oldest = messages[0]?.seq;
    return yield* withRoots(sql, channelId, {
      messages,
      before: oldest !== undefined && oldest > 1 ? oldest : null,
    });
  });

  /** The page with the roots of its replies that it does not hold itself. */
  const withRoots = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    page: { readonly messages: ReadonlyArray<ChannelMessage>; readonly before: number | null },
  ) {
    const held = new Set<string>(page.messages.map((message) => message.id));
    const missing = new Set<string>();
    for (const message of page.messages) {
      if (message.replyTo !== undefined && !held.has(message.replyTo.id)) {
        missing.add(message.replyTo.id);
      }
    }
    if (missing.size === 0) return page;
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId}
        AND message_id IN (SELECT value FROM json_each(${yield* encodeIds([...missing])}))
      ORDER BY seq
    `.pipe(NodeSqliteClient.readOnly);
    const roots = yield* withReactions(sql, channelId, yield* Effect.forEach(rows, toMessage));
    return roots.length === 0 ? page : { ...page, roots };
  });

  const readMessage = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messageId: ChannelMessageId,
  ) {
    const [row] = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId} AND message_id = ${messageId}
    `;
    if (row === undefined) {
      return yield* fail(`No message in this channel has id ${messageId}.`, { channelId });
    }
    const message = yield* toMessage(row);
    const reactions = (yield* reactionRowsByMessage(sql, channelId, [message.id])).get(message.id);
    if (reactions === undefined) return message;
    const delivery = yield* reactionDelivery(sql, channelId);
    return { ...message, reactions: toReactions(reactions, delivery(message.author)) };
  });

  /** The pinned messages this environment holds, newest pin first; a withdrawn one never shows. */
  const readPins = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, channelId: ChannelId) {
    const rows = yield* sql<
      MessageRow & { readonly pinnedByJson: string; readonly pinnedAt: string }
    >`
      SELECT ${sql.literal(messageColumns)}, pinned_by_json AS "pinnedByJson",
        pinned_at AS "pinnedAt"
      FROM (
        SELECT m.*, p.pinned_by_json, p.pinned_at, p.rowid AS pin_order FROM channel_pins p
        JOIN channel_messages m ON m.channel_id = p.channel_id AND m.message_id = p.message_id
        WHERE p.channel_id = ${channelId}
          AND NOT (m.amended_at IS NOT NULL AND m.amended_text = '')
      )
      ORDER BY pinned_at DESC, pin_order DESC
    `.pipe(NodeSqliteClient.readOnly);
    const messages = yield* withReactions(sql, channelId, yield* Effect.forEach(rows, toMessage));
    return yield* Effect.forEach(rows, (row, index) =>
      decodeParticipant(row.pinnedByJson).pipe(
        Effect.map((pinnedBy): ChannelPin => ({
          message: messages[index]!,
          pinnedBy,
          pinnedAt: row.pinnedAt,
        })),
      ),
    );
  });

  const pinsChanged = (sql: SqlClient.SqlClient, channelId: ChannelId) =>
    readPins(sql, channelId).pipe(
      Effect.map((pins): ChannelChange => ({
        _tag: "event",
        channelId,
        event: { type: "pins.changed", pins },
      })),
    );

  /**
   * Pins or unpins a message here: on the owner for good, on a mirror until the owner's pins come
   * back. Changes no fuse and wakes no one; a pin's only change is the pins list.
   */
  const pinInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    actor: Actor,
    input: { readonly messageId: ChannelMessageId; readonly pinned: boolean; readonly at: string },
  ) {
    const message = yield* readMessage(sql, channelId, input.messageId);
    if (input.pinned && message.amendment?.text === "") {
      return yield* fail("A withdrawn message cannot be pinned.", { channelId });
    }
    const changed = input.pinned
      ? yield* sql`
          INSERT INTO channel_pins (channel_id, message_id, pinned_by_json, pinned_at)
          VALUES (${channelId}, ${input.messageId}, ${yield* encodeParticipant(actor)}, ${input.at})
          ON CONFLICT DO NOTHING
          RETURNING 1
        `
      : yield* sql`
          DELETE FROM channel_pins WHERE channel_id = ${channelId} AND message_id = ${input.messageId}
          RETURNING 1
        `;
    if (changed.length === 0) return [];
    yield* touch(sql, channelId);
    return [yield* pinsChanged(sql, channelId)];
  });

  const readMembers = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, channelId: ChannelId) {
    const rows = yield* sql<MemberRow>`
      SELECT environment_id AS "environmentId", thread_id AS "threadId", title,
        last_read_seq AS "lastReadSeq"
      FROM channel_members WHERE channel_id = ${channelId}
      ORDER BY joined_at, thread_id
    `.pipe(NodeSqliteClient.readOnly);
    return rows;
  });

  const currentTitle = (threadId: string, fallback: string): Effect.Effect<string> =>
    threads.getThreadShell(ThreadId.make(threadId)).pipe(
      Effect.map((shell) => shell?.title ?? fallback),
      Effect.orElseSucceed(() => fallback),
    );

  /** Titles change after a member joins, so read them from the threads when listing. */
  const withCurrentTitle = (row: MemberRow): Effect.Effect<ChannelMember> =>
    (row.environmentId === localEnvironmentId
      ? currentTitle(row.threadId, row.title)
      : Effect.succeed(row.title)
    ).pipe(Effect.map((title) => ({ ...memberRef(row), title, lastReadSeq: row.lastReadSeq })));

  const readFormerMembers = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
  ) {
    const rows = yield* sql<FormerMemberRow>`
      SELECT environment_id AS "environmentId", thread_id AS "threadId", title,
        left_at AS "leftAt"
      FROM channel_former_members WHERE channel_id = ${channelId}
      ORDER BY left_at, thread_id
    `.pipe(NodeSqliteClient.readOnly);
    return rows.map(toFormerMember);
  });

  /** Remembers a member that left under the title it had last, with its reaction cursor. */
  const rememberFormerInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    left: {
      readonly environmentId: string;
      readonly threadId: string;
      readonly title: string;
      readonly reactionsDeliveredId: number;
    },
  ) {
    const title =
      left.environmentId === localEnvironmentId
        ? yield* currentTitle(left.threadId, left.title)
        : left.title;
    const leftAt = yield* now;
    yield* sql`
      INSERT INTO channel_former_members (channel_id, environment_id, thread_id, title, left_at,
        reactions_delivered_id)
      VALUES (${channelId}, ${left.environmentId}, ${left.threadId}, ${title}, ${leftAt},
        ${left.reactionsDeliveredId})
      ON CONFLICT DO UPDATE SET title = excluded.title, left_at = excluded.left_at,
        reactions_delivered_id = excluded.reactions_delivered_id
    `;
    return { ...memberRef(left), title, leftAt } satisfies ChannelFormerMember;
  });

  /**
   * Reaction cursors live where the author's thread runs: only reactions on messages by threads
   * here (or by the user) can be judged, the rest stay unknown.
   */
  const reactionDelivery = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
  ) {
    const rows = yield* sql<{
      readonly threadId: string;
      readonly cursor: number;
      readonly current: number;
    }>`
      SELECT thread_id AS "threadId", reactions_delivered_id AS "cursor", 1 AS "current"
      FROM channel_members
      WHERE channel_id = ${channelId} AND environment_id = ${localEnvironmentId}
      UNION ALL
      SELECT thread_id AS "threadId", reactions_delivered_id AS "cursor", 0 AS "current"
      FROM channel_former_members
      WHERE channel_id = ${channelId} AND environment_id = ${localEnvironmentId}
    `.pipe(NodeSqliteClient.readOnly);
    const cursors = new Map<string, number>();
    for (const row of rows.toSorted((a, b) => a.current - b.current)) {
      cursors.set(row.threadId, row.cursor);
    }
    return (author: ChannelMessage["author"]): ReactionDelivery =>
      (row) => {
        if (isUnknownUnionMember(author)) return undefined;
        if (author.kind === "user") return true;
        if (reactorKey(reactorOf(row)) === reactorKey(author)) return true;
        if (author.environmentId !== localEnvironmentId) return undefined;
        const cursor = cursors.get(author.threadId);
        return cursor !== undefined && row.reactionId <= cursor;
      };
  });

  const postInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    actor: Actor,
    written: string,
    messageId: ChannelMessageId,
    createdAt: string,
    files: {
      readonly attachments: ReadonlyArray<ChatAttachment>;
      /** The linked environment holding them; undefined when this one does. */
      readonly on?: EnvironmentId | undefined;
    },
    thread?: { readonly root: ChannelMessage; readonly replyTo: ChannelReplyTo } | undefined,
    via?: string | undefined,
  ) {
    const row = yield* readChannelRow(sql, channelId);
    const { text, tags, tagsJson } = yield* mentionsOf(sql, channelId, actor, written);
    const seq = row.lastSeq + 1;
    const revision = yield* touch(sql, channelId);
    const attached = files.attachments.length > 0;
    yield* sql`
      INSERT INTO channel_messages (channel_id, seq, message_id, author_kind,
        author_environment_id, author_thread_id, text, tags_json, tags_user, created_at, revision,
        attachments_json, attachments_on, reply_to, reply_to_seq, via)
      VALUES (${channelId}, ${seq}, ${messageId}, ${actor.kind},
        ${actor.kind === "agent" ? actor.environmentId : null},
        ${actor.kind === "agent" ? actor.threadId : null}, ${text}, ${tagsJson},
        ${tags.some((tag) => tag.kind === "user") ? 1 : 0}, ${createdAt}, ${revision},
        ${attached ? yield* encodeAttachments(files.attachments) : null},
        ${attached ? (files.on ?? null) : null}, ${thread?.replyTo.id ?? null},
        ${thread?.replyTo.seq ?? null}, ${via ?? null})
    `;
    // Only what the user typed resets the fuse and moves the user's marker. An outside app posts
    // as the user too, and with channel agents it could otherwise loop under the user's name.
    const typedByUser = actor.kind === "user" && via === undefined;
    const wasHeld = row.deliveryHeld === 1;
    const consecutive = typedByUser ? 0 : row.consecutiveAgentMessages + 1;
    // What the user types into a held channel is their answer to the hold: it releases the channel,
    // and the held messages go out with it, the user's last.
    const deliveryHeld = !typedByUser && (wasHeld || consecutive >= FUSE_AGENT_MESSAGES);
    yield* sql`
      UPDATE channels
      SET last_seq = ${seq}, latest_message_at = ${createdAt},
        consecutive_agent_messages = ${consecutive}, delivery_held = ${deliveryHeld ? 1 : 0},
        user_last_read_seq = CASE WHEN ${typedByUser ? 1 : 0} = 1 THEN ${seq}
          ELSE user_last_read_seq END
      WHERE channel_id = ${channelId}
    `;
    // An agent has read its own message only when it had read everything before it.
    const movedAgentMarker =
      actor.kind === "agent"
        ? yield* sql`
            UPDATE channel_members SET last_read_seq = ${seq}
            WHERE channel_id = ${channelId} AND environment_id = ${actor.environmentId}
              AND thread_id = ${actor.threadId} AND last_read_seq = ${seq - 1}
            RETURNING 1
          `.pipe(Effect.map((rows) => rows.length > 0))
        : false;
    const message: ChannelMessage = {
      id: messageId,
      seq,
      author: actor,
      text,
      tags,
      createdAt,
      ...(attached ? { attachments: files.attachments } : {}),
      ...(attached && files.on !== undefined ? { attachmentsElsewhere: files.on } : {}),
      ...(thread === undefined ? {} : { replyTo: thread.replyTo }),
      ...(via === undefined ? {} : { via }),
    };
    const events: Array<ChannelEvent> = [
      {
        type: "message.posted",
        message,
        ...(thread === undefined ? {} : { root: thread.root }),
      },
    ];
    if (typedByUser || movedAgentMarker) {
      events.push({ type: "readMarker.moved", reader: actor, lastReadSeq: seq });
    }
    if (deliveryHeld !== wasHeld) events.push({ type: "hold.changed", deliveryHeld });
    return {
      message,
      deliveryHeld,
      changes: [
        ...events.map((event): ChannelChange => ({ _tag: "event", channelId, event })),
        { _tag: "shell", channelId } satisfies ChannelChange,
      ],
    };
  });

  /**
   * The thread a reply to `target` joins: the target's, or its root's when the target is itself a
   * reply, since threads have one level. A withdrawn root takes no replies.
   */
  const threadRootInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    target: ChannelMessageId | number,
  ) {
    const id = typeof target === "number" ? yield* messageIdAt(sql, channelId, target) : target;
    const message = yield* readMessage(sql, channelId, id);
    const root =
      message.replyTo === undefined
        ? message
        : yield* readMessage(sql, channelId, message.replyTo.id);
    if (root.amendment?.text === "") {
      return yield* fail(
        "That message was withdrawn, so it takes no replies; post in the channel instead.",
        { channelId },
      );
    }
    return { root, replyTo: { id: root.id, seq: root.seq } satisfies ChannelReplyTo };
  });

  /**
   * Unseen messages by others where `member` posts, with all it would be sent up to the newest of
   * them; its marker moves there. Not while delivery is held; a withdrawn message holds nothing
   * back.
   */
  const arrivedInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    owned: boolean,
    member: ChannelMemberRef,
    thread: { readonly root: ChannelMessage } | undefined,
  ) {
    const [state] = yield* sql<{ readonly lastReadSeq: number; readonly deliveryHeld: number }>`
      SELECT m.last_read_seq AS "lastReadSeq", c.delivery_held AS "deliveryHeld"
      FROM channel_members m JOIN channels c ON c.channel_id = m.channel_id
      WHERE m.channel_id = ${channelId} AND m.environment_id = ${member.environmentId}
        AND m.thread_id = ${member.threadId}
    `;
    if (state === undefined || state.deliveryHeld === 1) return undefined;
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId} AND seq > ${state.lastReadSeq}
      ORDER BY seq LIMIT ${PENDING_MESSAGES}
    `;
    const unseen = yield* Effect.forEach(rows, toMessage);
    const threads = yield* readThreads(sql, channelId, unseen);
    const { mine, forMember } = channelRecipient(member, threads, !owned);
    // A reply's thread may be answered top-level, and a new topic may already be answered in a
    // thread the member follows.
    const inPlace = (message: ChannelMessage) =>
      thread === undefined
        ? message.replyTo === undefined || forMember(message)
        : message.id === thread.root.id ||
          message.replyTo?.id === thread.root.id ||
          (message.replyTo === undefined && message.seq > thread.root.seq);
    const shown = unseen.filter(
      (message) => !mine(message.author) && (forMember(message) || inPlace(message)),
    );
    const newest = shown.findLast(
      (message) => inPlace(message) && message.amendment?.text !== "",
    )?.seq;
    if (newest === undefined) return undefined;
    const messages: Array<ChannelMessage> = [];
    let chars = 0;
    for (const message of shown) {
      if (message.seq > newest) break;
      chars += (message.amendment?.text ?? message.text).length + 200;
      if (chars > ARRIVED_CHARS && messages.length > 0) break;
      messages.push(message);
    }
    const through = messages.at(-1)!.seq;
    yield* sql`
      UPDATE channel_members SET last_read_seq = ${through}
      WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
        AND thread_id = ${member.threadId}
    `;
    yield* touch(sql, channelId);
    const event: ChannelEvent = {
      type: "readMarker.moved",
      reader: { kind: "agent", ...member },
      lastReadSeq: through,
    };
    return {
      result: {
        notPosted: true as const,
        member,
        messages,
        threads,
        members: yield* readMembers(sql, channelId),
        formerMembers: yield* readFormerMembers(sql, channelId),
        more: through < newest,
      },
      changes: [
        { _tag: "event", channelId, event },
        ...(owned ? [] : [{ _tag: "sync" } as const]),
      ] satisfies ReadonlyArray<ChannelChange>,
    };
  });

  /** An outside app (`via`) amends only what it posted itself; the user amends any of theirs. */
  const assertAuthor = (
    original: { readonly author: ChannelParticipant; readonly via?: string | undefined },
    actor: Actor,
    channelId: ChannelId,
    via?: string | undefined,
  ) => {
    const author = original.author;
    const isAuthor =
      author.kind === actor.kind &&
      (actor.kind === "user"
        ? via === undefined || original.via === via
        : author.kind === "agent" && sameMember(author, actor));
    return isAuthor
      ? Effect.void
      : Effect.fail(fail("Only the author of a message can amend it.", { channelId }));
  };

  const amendInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    actor: Actor,
    messageId: ChannelMessageId,
    written: string,
    amendedAt: string,
    via?: string | undefined,
  ) {
    const original = yield* readMessage(sql, channelId, messageId);
    yield* assertAuthor(original, actor, channelId, via);
    const { text, tags, tagsJson } = yield* mentionsOf(sql, channelId, actor, written);
    const revision = yield* touch(sql, channelId);
    yield* sql`
      UPDATE channel_messages SET amended_text = ${text}, amended_at = ${amendedAt},
        tags_json = ${tagsJson}, tags_user = ${tags.some((tag) => tag.kind === "user") ? 1 : 0},
        revision = ${revision}
      WHERE channel_id = ${channelId} AND message_id = ${messageId}
    `;
    const message: ChannelMessage = { ...original, tags, amendment: { text, amendedAt } };
    const changes: Array<ChannelChange> = [
      { _tag: "event", channelId, event: { type: "message.amended", message } },
    ];
    // A withdrawn message no longer needs resolving, so it leaves the pins.
    if (text === "") {
      const unpinned = yield* sql`
        DELETE FROM channel_pins WHERE channel_id = ${channelId} AND message_id = ${messageId}
        RETURNING 1
      `;
      if (unpinned.length > 0) changes.push(yield* pinsChanged(sql, channelId));
    }
    return { message, changes };
  });

  const messageIdAt = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    seq: number,
  ) {
    const [row] = yield* sql<{ readonly id: string }>`
      SELECT message_id AS "id" FROM channel_messages
      WHERE channel_id = ${channelId} AND seq = ${seq}
    `;
    if (row === undefined) {
      return yield* fail(`No message in this channel has seq ${seq}.`, { channelId });
    }
    return ChannelMessageId.make(row.id);
  });

  /** The actor's reaction added or removed; on the owner it also moves the fuse. */
  const reactInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    actor: Actor,
    input: {
      readonly messageId: ChannelMessageId;
      readonly kind: ChannelReactionKind;
      readonly remove: boolean;
      readonly at: string;
      readonly owned: boolean;
    },
  ) {
    const message = yield* readMessage(sql, channelId, input.messageId);
    const changed = input.remove
      ? yield* sql`
          DELETE FROM channel_reactions
          WHERE message_id = ${input.messageId} AND reactor_key = ${reactorKey(actor)}
            AND kind = ${input.kind}
          RETURNING 1
        `
      : yield* sql`
          INSERT INTO channel_reactions (channel_id, message_id, reactor_key, reactor_kind,
            reactor_environment_id, reactor_thread_id, kind, created_at)
          VALUES (${channelId}, ${input.messageId}, ${reactorKey(actor)}, ${actor.kind},
            ${actor.kind === "agent" ? actor.environmentId : null},
            ${actor.kind === "agent" ? actor.threadId : null}, ${input.kind}, ${input.at})
          ON CONFLICT DO NOTHING
          RETURNING 1
        `;
    if (changed.length === 0) return [];
    const rows = (yield* reactionRowsByMessage(sql, channelId, [input.messageId])).get(
      input.messageId,
    );
    const changes: Array<ChannelChange> = [
      {
        _tag: "event",
        channelId,
        event: {
          type: "reactions.changed",
          messageId: input.messageId,
          seq: message.seq,
          reactions: toReactions(
            rows ?? [],
            (yield* reactionDelivery(sql, channelId))(message.author),
          ),
        },
      },
    ];
    if (!input.owned) return changes;
    const revision = yield* touch(sql, channelId);
    yield* sql`
      UPDATE channel_messages SET revision = ${revision}
      WHERE channel_id = ${channelId} AND message_id = ${input.messageId}
    `;
    if (input.remove) return changes;
    // A rule that unpins a pinned message once it gets a check reaction would go here: on the
    // owner only, since mirrors take the owner's pins. Not done; whether a check resolves a pin
    // is undecided.
    const row = yield* readChannelRow(sql, channelId);
    const wasHeld = row.deliveryHeld === 1;
    const consecutive = actor.kind === "user" ? 0 : row.consecutiveAgentMessages + 1;
    const deliveryHeld = wasHeld || consecutive >= FUSE_AGENT_MESSAGES;
    yield* sql`
      UPDATE channels SET consecutive_agent_messages = ${consecutive},
        delivery_held = ${deliveryHeld ? 1 : 0}
      WHERE channel_id = ${channelId}
    `;
    if (deliveryHeld !== wasHeld) {
      changes.push(
        { _tag: "event", channelId, event: { type: "hold.changed", deliveryHeld } },
        { _tag: "shell", channelId },
      );
    }
    return changes;
  });

  const insertMemberInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    member: ChannelMemberRef,
    fields: {
      readonly title: string;
      readonly lastReadSeq: number;
      readonly joinedAt: string;
      readonly invitedBy: Actor | null;
      readonly syncedReadSeq: number;
    },
  ) {
    const invitedBy = fields.invitedBy === null ? null : yield* encodeParticipant(fields.invitedBy);
    const inserted = yield* sql`
      INSERT INTO channel_members (channel_id, environment_id, thread_id, title,
        last_read_seq, joined_at, invited_by_json, synced_read_seq, reactions_delivered_id)
      VALUES (${channelId}, ${member.environmentId}, ${member.threadId}, ${fields.title},
        ${fields.lastReadSeq}, ${fields.joinedAt}, ${invitedBy}, ${fields.syncedReadSeq},
        COALESCE(
          (SELECT reactions_delivered_id FROM channel_former_members
            WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
              AND thread_id = ${member.threadId}),
          (SELECT COALESCE(MAX(reaction_id), 0) FROM channel_reactions)))
      ON CONFLICT DO NOTHING
      RETURNING 1
    `;
    if (inserted.length > 0) yield* forgetFormerInTx(sql, channelId, member);
    return inserted.length > 0;
  });

  /** A thread that joins again is a member, no longer a former one. */
  const forgetFormerInTx = (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    member: ChannelMemberRef,
  ) => sql`
    DELETE FROM channel_former_members
    WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
      AND thread_id = ${member.threadId}
  `;

  const removeMemberInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    member: ChannelMemberRef,
  ) {
    const [removed] = yield* sql<{ readonly title: string; readonly reactionsDeliveredId: number }>`
      DELETE FROM channel_members
      WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
        AND thread_id = ${member.threadId}
      RETURNING title, reactions_delivered_id AS "reactionsDeliveredId"
    `;
    if (removed === undefined) return [];
    yield* touch(sql, channelId);
    const former = yield* rememberFormerInTx(sql, channelId, { ...member, ...removed });
    return [
      {
        _tag: "event",
        channelId,
        event: {
          type: "member.removed",
          member: { environmentId: member.environmentId, threadId: member.threadId },
          former,
        },
      },
      { _tag: "shell", channelId },
    ] satisfies ReadonlyArray<ChannelChange>;
  });

  const releaseInTx = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, channelId: ChannelId) {
    const row = yield* readChannelRow(sql, channelId);
    yield* sql`
      UPDATE channels SET delivery_held = 0, consecutive_agent_messages = 0
      WHERE channel_id = ${channelId}
    `;
    if (row.deliveryHeld === 0) return [];
    yield* touch(sql, channelId);
    return [
      { _tag: "event", channelId, event: { type: "hold.changed", deliveryHeld: false } },
      { _tag: "shell", channelId },
    ] satisfies ReadonlyArray<ChannelChange>;
  });

  /**
   * The files this environment may hold for the channel: its messages' (taken here, received, or
   * partly received) and its queued posts'.
   */
  const localAttachments = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
  ) {
    const rows = yield* sql<{ readonly attachmentsJson: string }>`
      SELECT attachments_json AS "attachmentsJson" FROM channel_messages
      WHERE channel_id = ${channelId} AND attachments_json IS NOT NULL
    `;
    const held = yield* Effect.forEach(rows, (row) => decodeAttachments(row.attachmentsJson));
    const queued = (yield* readPendingOps(sql, channelId)).flatMap((op) =>
      op.kind === "post" ? (op.attachments ?? []) : [],
    );
    return [...held.flat(), ...queued];
  });

  const readPendingOps = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
  ) {
    const rows = yield* sql<{ readonly opJson: string }>`
      SELECT op_json AS "opJson" FROM channel_outbox
      WHERE channel_id = ${channelId} ORDER BY op_seq
    `;
    return yield* Effect.forEach(rows, (row) => decodeOp(row.opJson));
  });

  const dropInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    owner: EnvironmentId,
  ) {
    const attachments = yield* localAttachments(sql, channelId);
    yield* sql`DELETE FROM channels WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_members WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_former_members WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_messages WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_reactions WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_pins WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_outbox WHERE channel_id = ${channelId}`;
    yield* sql`DELETE FROM channel_file_transfers WHERE channel_id = ${channelId}`;
    return [
      { _tag: "deleted", channelId, ownerEnvironmentId: owner, attachments },
    ] satisfies ReadonlyArray<ChannelChange>;
  });

  const copyAttachmentsForThread: ChannelService["Service"]["copyAttachmentsForThread"] = Effect.fn(
    "ChannelService.copyAttachmentsForThread",
  )(function* (threadId, key, attachments) {
    if (attachments.length === 0) return [];
    return yield* withStorage(copyChannelAttachmentsForThread(threadId, key, attachments)).pipe(
      Effect.orElseSucceed(() => []),
    );
  });

  const subscribeChannels: ChannelService["Service"]["subscribeChannels"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sql = yield* database;
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        const channels = yield* readShells(sql).pipe(storageError("Could not read the channels."));
        const snapshot: ChannelsEvent = { type: "snapshot", channels };
        return Stream.concat(
          Stream.make(snapshot),
          Stream.fromSubscription(subscription).pipe(
            Stream.filterMap((change) =>
              change._tag === "shell" || change._tag === "deleted"
                ? Result.succeed(change)
                : Result.fail(change),
            ),
            Stream.mapEffect((change): Effect.Effect<ChannelsEvent, ChannelError> =>
              Effect.gen(function* () {
                const shell =
                  change._tag === "deleted"
                    ? undefined
                    : yield* readShell(sql, change.channelId).pipe(
                        storageError("Could not read the channel.", change.channelId),
                      );
                return shell === undefined
                  ? {
                      type: "removed",
                      channel: {
                        ownerEnvironmentId:
                          change._tag === "deleted"
                            ? change.ownerEnvironmentId
                            : localEnvironmentId,
                        channelId: change.channelId,
                      },
                    }
                  : { type: "changed", channel: shell };
              }),
            ),
          ),
        );
      }),
    );

  const subscribeChannel: ChannelService["Service"]["subscribeChannel"] = (channel) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const sql = yield* database;
        const { channelId } = channel;
        yield* resolveChannel(sql, channel).pipe(storageError("Could not read the channel."));
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot = yield* Effect.gen(function* () {
          const row = yield* readChannelRow(sql, channelId);
          const [userState] = yield* sql<{ readonly lastReadSeq: number }>`
            SELECT user_last_read_seq AS "lastReadSeq" FROM channels WHERE channel_id = ${channelId}
          `;
          const page = yield* readPage(sql, channelId, row.lastSeq + 1);
          const members = yield* readMembers(sql, channelId);
          const formerMembers = yield* readFormerMembers(sql, channelId);
          const pendingPosts = yield* readPendingPosts(sql, channelId);
          const pins = yield* readPins(sql, channelId);
          return {
            row,
            page,
            members,
            formerMembers,
            pendingPosts,
            pins,
            userLastReadSeq: userState?.lastReadSeq ?? 0,
          };
        }).pipe(storageError("Could not read the channel.", channelId));
        const members = yield* Effect.forEach(snapshot.members, withCurrentTitle);
        const first: ChannelEvent = {
          type: "snapshot",
          ...snapshot.page,
          members,
          ...(snapshot.formerMembers.length === 0 ? {} : { formerMembers: snapshot.formerMembers }),
          userLastReadSeq: snapshot.userLastReadSeq,
          ...(snapshot.pendingPosts.length === 0 ? {} : { pendingPosts: snapshot.pendingPosts }),
          ...(snapshot.pins.length === 0 ? {} : { pins: snapshot.pins }),
        };
        const loadedThrough = snapshot.row.lastSeq;
        return Stream.concat(
          Stream.make(first),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change._tag !== "sync" && change.channelId === channelId),
            Stream.takeWhile((change) => change._tag !== "deleted"),
            Stream.filterMap((change) =>
              change._tag !== "event" ||
              // The snapshot may already hold a message posted while it was read.
              (change.event.type === "message.posted" && change.event.message.seq <= loadedThrough)
                ? Result.fail(change)
                : Result.succeed(change.event),
            ),
          ),
        );
      }),
    );

  const history: ChannelService["Service"]["history"] = Effect.fn("ChannelService.history")(
    function* (channel, before) {
      const sql = yield* database;
      return yield* Effect.gen(function* () {
        yield* resolveChannel(sql, channel);
        return yield* readPage(sql, channel.channelId, before);
      }).pipe(storageError("Could not read the channel's messages.", channel.channelId));
    },
  );

  const create: ChannelService["Service"]["create"] = Effect.fn("ChannelService.create")(
    function* (actor, input) {
      const owner = input.ownerEnvironmentId;
      const owned = owner === localEnvironmentId;
      const creator = actor.kind === "agent" ? yield* requireLocalThread(actor) : null;
      const permissionLevel = creator?.runtimeMode ?? input.permissionLevel;
      if (permissionLevel === undefined) {
        return yield* fail("A channel created by the user needs a permission level.");
      }
      const channelId = ChannelId.make(`channel:${yield* random.uuidV4()}`);
      const createdAt = yield* now;
      return yield* commit("Could not create the channel.", channelId, (sql) =>
        Effect.gen(function* () {
          if (!owned) {
            const peer = yield* readPeer(sql, owner);
            if (peer === undefined) {
              return yield* fail(
                `Environment ${owner} has not exchanged channels with this one yet. Both must run a version with channel sync and be linked, in either direction.`,
              );
            }
            if (!levelWithin(permissionLevel, peer.access)) {
              return yield* fail(aboveLink(permissionLevel, peer.access));
            }
            const refusal = creator === null ? undefined : fenceRefusal(creator, peer);
            if (refusal !== undefined) return yield* fail(refusal);
          }
          yield* sql`
            INSERT INTO channels (channel_id, owner_environment_id, name, description,
              permission_level, created_at, revision)
            VALUES (${channelId}, ${owner}, ${input.name}, ${input.description},
              ${permissionLevel}, ${createdAt}, 1)
          `;
          if (actor.kind === "agent" && creator !== null) {
            yield* insertMemberInTx(sql, channelId, actor, {
              title: creator.title,
              lastReadSeq: 0,
              joinedAt: createdAt,
              invitedBy: null,
              syncedReadSeq: -1,
            });
          }
          if (!owned) {
            yield* enqueue(sql, channelId, {
              opSeq: 0,
              kind: "create",
              name: input.name,
              description: input.description,
              permissionLevel,
              by: actor,
              ...(creator === null ? {} : { title: creator.title }),
              createdAt,
            });
          }
          const shell = yield* readShell(sql, channelId);
          if (shell === undefined)
            return yield* fail("The new channel disappeared.", { channelId });
          return {
            result: shell,
            changes: [{ _tag: "shell", channelId }, ...(owned ? [] : [{ _tag: "sync" } as const])],
          };
        }),
      );
    },
  );

  /**
   * A post, unless `before` holds it back in the same transaction and returns that instead; what
   * `before` applied otherwise commits with the post.
   */
  const postWith = Effect.fnUntraced(function* <B>(
    actor: Actor,
    input: Parameters<ChannelService["Service"]["post"]>[1],
    before: (
      sql: SqlClient.SqlClient,
      owned: boolean,
      thread: { readonly root: ChannelMessage } | undefined,
    ) => Effect.Effect<
      | { readonly held: { readonly result: B; readonly changes: ReadonlyArray<ChannelChange> } }
      | { readonly applied: ReadonlyArray<ChannelChange> },
      ChannelError | SqlError.SqlError | Schema.SchemaError
    >,
  ) {
    const { channelId } = input.channel;
    const messageId = ChannelMessageId.make(`channel-message:${yield* random.uuidV4()}`);
    const createdAt = yield* now;
    const claimed =
      input.attachments === undefined || input.attachments.length === 0
        ? { attachments: [], claimedPaths: [] }
        : yield* withStorage(claimChannelAttachments(channelId, input.attachments)).pipe(
            Effect.mapError((error) =>
              typeof error === "string" ? fail(error, { channelId }) : error,
            ),
          );
    const { attachments } = claimed;
    return yield* commit<ChannelPostResult | B, never>(
      "Could not post the message.",
      channelId,
      (sql) =>
        Effect.gen(function* () {
          const { owned } = yield* resolveChannel(sql, input.channel);
          yield* requireActorMember(sql, channelId, actor);
          const thread =
            input.replyTo === undefined
              ? undefined
              : yield* threadRootInTx(sql, channelId, input.replyTo);
          const first = yield* before(sql, owned, thread);
          if ("held" in first) return first.held;
          if (owned) {
            const posted = yield* postInTx(
              sql,
              channelId,
              actor,
              input.text,
              messageId,
              createdAt,
              { attachments },
              thread,
              input.via,
            );
            const pinned =
              input.pin === true
                ? yield* pinInTx(sql, channelId, actor, {
                    messageId,
                    pinned: true,
                    at: createdAt,
                  })
                : [];
            const result: ChannelPostResult = {
              message: posted.message,
              deliveryHeld: posted.deliveryHeld,
            };
            return { result, changes: [...first.applied, ...posted.changes, ...pinned] };
          }
          const row = yield* readChannelRow(sql, channelId);
          const { text, tags } = yield* mentionsOf(sql, channelId, actor, input.text);
          yield* enqueue(sql, channelId, {
            opSeq: 0,
            kind: "post",
            messageId,
            author: actor,
            text,
            createdAt,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(thread === undefined ? {} : { replyTo: thread.replyTo.id }),
            ...(input.via === undefined ? {} : { via: input.via }),
          });
          // The owner pins it right after accepting it; it is not shown here before that.
          if (input.pin === true) {
            yield* enqueue(sql, channelId, {
              opSeq: 0,
              kind: "pin",
              messageId,
              by: actor,
              at: createdAt,
            });
          }
          const result: ChannelPostResult = {
            message: {
              id: messageId,
              seq: 0,
              author: actor,
              text,
              tags,
              createdAt,
              ...(attachments.length > 0 ? { attachments } : {}),
              ...(thread === undefined ? {} : { replyTo: thread.replyTo }),
              ...(input.via === undefined ? {} : { via: input.via }),
            },
            deliveryHeld: row.deliveryHeld === 1,
            pending: true,
          };
          const changes: Array<ChannelChange> = [...first.applied, { _tag: "sync" }];
          if (actor.kind === "user") {
            changes.push({
              _tag: "event",
              channelId,
              event: {
                type: "pendingPosts.changed",
                pendingPosts: yield* readPendingPosts(sql, channelId),
              },
            });
          }
          return { result, changes };
        }),
    ).pipe(
      Effect.tapError(() =>
        claimed.claimedPaths.length === 0
          ? Effect.void
          : withStorage(releaseClaimedAttachments(claimed.claimedPaths)).pipe(Effect.ignore),
      ),
    );
  });

  const post: ChannelService["Service"]["post"] = Effect.fn("ChannelService.post")((actor, input) =>
    postWith<never>(actor, input, () => Effect.succeed({ applied: [] })),
  );

  const memberPost: ChannelService["Service"]["memberPost"] = Effect.fn(
    "ChannelService.memberPost",
  )(function* (member, input) {
    const actor = { kind: "agent", ...member } satisfies Actor;
    const at = yield* now;
    const { channel } = input;
    const posted = yield* postWith(actor, input, (sql, owned, thread) =>
      Effect.gen(function* () {
        const held = yield* arrivedInTx(sql, channel.channelId, owned, member, thread);
        if (held !== undefined) return { held };
        const applied: Array<ChannelChange> = [];
        if (input.react !== undefined) {
          applied.push(...(yield* reactTx(sql, actor, { channel, ...input.react }, at)));
        }
        for (const pin of input.pins ?? []) {
          applied.push(...(yield* pinTx(sql, actor, { channel, ...pin }, at)));
        }
        return { applied };
      }),
    );
    if (!("notPosted" in posted)) return posted;
    return { ...posted, members: yield* Effect.forEach(posted.members, withCurrentTitle) };
  });

  const amend: ChannelService["Service"]["amend"] = Effect.fn("ChannelService.amend")(
    function* (actor, input) {
      const { channelId } = input.channel;
      const amendedAt = yield* now;
      return yield* commit("Could not amend the message.", channelId, (sql) =>
        Effect.gen(function* () {
          const { owned } = yield* resolveChannel(sql, input.channel);
          if (owned) {
            const amended = yield* amendInTx(
              sql,
              channelId,
              actor,
              input.messageId,
              input.text,
              amendedAt,
              input.via,
            );
            return { result: amended.message, changes: amended.changes };
          }
          const original = yield* readMessage(sql, channelId, input.messageId);
          yield* assertAuthor(original, actor, channelId, input.via);
          const { text, tags } = yield* mentionsOf(sql, channelId, actor, input.text);
          yield* enqueue(sql, channelId, {
            opSeq: 0,
            kind: "amend",
            messageId: input.messageId,
            author: actor,
            text,
            amendedAt,
          });
          return {
            result: { ...original, tags, amendment: { text, amendedAt } },
            changes: [{ _tag: "sync" }],
          };
        }),
      );
    },
  );

  /** The actor's reaction in a transaction; a mirror queues it for the owner too. */
  const reactTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    actor: Actor,
    input: Parameters<ChannelService["Service"]["react"]>[1],
    at: string,
  ) {
    const { channelId } = input.channel;
    const { owned } = yield* resolveChannel(sql, input.channel);
    yield* requireActorMember(sql, channelId, actor);
    const remove = input.remove === true;
    const messageId =
      typeof input.message === "number"
        ? yield* messageIdAt(sql, channelId, input.message)
        : input.message;
    const changes = yield* reactInTx(sql, channelId, actor, {
      messageId,
      kind: input.kind,
      remove,
      at,
      owned,
    });
    if (owned || changes.length === 0) return changes;
    yield* enqueue(sql, channelId, {
      opSeq: 0,
      kind: "react",
      messageId,
      by: actor,
      reaction: input.kind,
      ...(remove ? { remove: true } : {}),
      at,
    });
    return [...changes, { _tag: "sync" } as const];
  });

  const react: ChannelService["Service"]["react"] = Effect.fn("ChannelService.react")(
    function* (actor, input) {
      const at = yield* now;
      return yield* commit("Could not change the reaction.", input.channel.channelId, (sql) =>
        reactTx(sql, actor, input, at).pipe(
          Effect.map((changes) => ({ result: undefined, changes })),
        ),
      );
    },
  );

  /** A pin or unpin in a transaction; a mirror queues it for the owner too. */
  const pinTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    actor: Actor,
    input: Parameters<ChannelService["Service"]["pinMessage"]>[1],
    at: string,
  ) {
    const { channelId } = input.channel;
    const { owned } = yield* resolveChannel(sql, input.channel);
    yield* requireActorMember(sql, channelId, actor);
    const messageId =
      typeof input.message === "number"
        ? yield* messageIdAt(sql, channelId, input.message)
        : input.message;
    const changes = yield* pinInTx(sql, channelId, actor, {
      messageId,
      pinned: input.pinned,
      at,
    });
    if (owned || changes.length === 0) return changes;
    yield* enqueue(sql, channelId, {
      opSeq: 0,
      kind: "pin",
      messageId,
      by: actor,
      ...(input.pinned ? {} : { remove: true }),
      at,
    });
    return [...changes, { _tag: "sync" } as const];
  });

  const pinMessage: ChannelService["Service"]["pinMessage"] = Effect.fn(
    "ChannelService.pinMessage",
  )(function* (actor, input) {
    const at = yield* now;
    return yield* commit("Could not change the pin.", input.channel.channelId, (sql) =>
      pinTx(sql, actor, input, at).pipe(Effect.map((changes) => ({ result: undefined, changes }))),
    );
  });

  const update: ChannelService["Service"]["update"] = Effect.fn("ChannelService.update")(
    function* (actor, input) {
      const { channelId } = input.channel;
      return yield* commit("Could not update the channel.", channelId, (sql) =>
        Effect.gen(function* () {
          const { owner, owned } = yield* resolveChannel(sql, input.channel);
          if (!owned) return yield* ownedElsewhere(owner, channelId, "rename it");
          yield* requireActorMember(sql, channelId, actor);
          yield* sql`
            UPDATE channels
            SET name = COALESCE(${input.name ?? null}, name),
              description = COALESCE(${input.description ?? null}, description)
            WHERE channel_id = ${channelId}
          `;
          yield* touch(sql, channelId);
          const shell = yield* readShell(sql, channelId);
          if (shell === undefined) return yield* fail("The channel disappeared.", { channelId });
          return { result: shell, changes: [{ _tag: "shell", channelId }] };
        }),
      );
    },
  );

  const setArchived: ChannelService["Service"]["setArchived"] = Effect.fn(
    "ChannelService.setArchived",
  )(function* (actor, input) {
    const { channelId } = input.channel;
    const archivedAt = input.archived ? yield* now : null;
    return yield* commit("Could not archive the channel.", channelId, (sql) =>
      Effect.gen(function* () {
        const { owner, owned } = yield* resolveChannel(sql, input.channel);
        if (!owned) return yield* ownedElsewhere(owner, channelId, "archive it");
        yield* requireActorMember(sql, channelId, actor);
        yield* sql`
          UPDATE channels SET archived_at = ${archivedAt} WHERE channel_id = ${channelId}
        `;
        yield* touch(sql, channelId);
        return { result: undefined, changes: [{ _tag: "shell", channelId }] };
      }),
    );
  });

  const inviteMember: ChannelService["Service"]["inviteMember"] = Effect.fn(
    "ChannelService.inviteMember",
  )(function* (actor, input) {
    const { channelId } = input.channel;
    const local = input.member.environmentId === localEnvironmentId;
    const thread = local ? yield* requireLocalThread(input.member) : null;
    const joinedAt = yield* now;
    return yield* commit("Could not invite the member.", channelId, (sql) =>
      Effect.gen(function* () {
        const { owner, owned } = yield* resolveChannel(sql, input.channel);
        const row = yield* readChannelRow(sql, channelId);
        yield* requireActorMember(sql, channelId, actor);
        if (thread !== null) {
          if (thread.runtimeMode !== row.permissionLevel) {
            return yield* fail(
              `Thread ${input.member.threadId} runs in ${thread.runtimeMode} mode and this channel is for ${row.permissionLevel} threads. Members must run in exactly the channel's mode.`,
              { channelId },
            );
          }
          yield* assertLinksAllow(sql, channelId, owner, row.permissionLevel, thread);
        } else if (!owned) {
          return yield* ownedElsewhere(
            owner,
            channelId,
            "invite threads of environments other than this one",
          );
        } else {
          // Checked against its mode where it runs, when the channel reaches it.
          const peer = yield* readPeer(sql, input.member.environmentId);
          if (peer === undefined) {
            return yield* fail(
              `Environment ${input.member.environmentId} has not exchanged channels with this one yet. Both must run a version with channel sync and be linked, in either direction.`,
              { channelId },
            );
          }
          if (!levelWithin(row.permissionLevel, peer.access)) {
            return yield* fail(aboveLink(row.permissionLevel, peer.access), { channelId });
          }
          yield* assertLocalMembersAllow(sql, channelId, peer);
        }
        const title = thread?.title ?? input.member.threadId;
        const inserted = yield* insertMemberInTx(sql, channelId, input.member, {
          title,
          lastReadSeq: row.lastSeq,
          joinedAt,
          invitedBy: actor,
          syncedReadSeq: -1,
        });
        const [current] = yield* sql<MemberRow>`
          SELECT environment_id AS "environmentId", thread_id AS "threadId", title,
            last_read_seq AS "lastReadSeq"
          FROM channel_members
          WHERE channel_id = ${channelId} AND environment_id = ${input.member.environmentId}
            AND thread_id = ${input.member.threadId}
        `;
        if (current === undefined) return yield* fail("The new member disappeared.", { channelId });
        const member: ChannelMember = {
          ...memberRef(current),
          title: thread?.title ?? current.title,
          lastReadSeq: current.lastReadSeq,
        };
        if (!inserted) return { result: member, changes: [] };
        if (owned) yield* touch(sql, channelId);
        else {
          yield* enqueue(sql, channelId, {
            opSeq: 0,
            kind: "join",
            member: input.member,
            title,
            by: actor,
          });
        }
        return {
          result: member,
          changes: [
            { _tag: "event", channelId, event: { type: "member.changed", member } },
            { _tag: "shell", channelId },
            ...(owned ? [] : [{ _tag: "sync" } as const]),
          ],
        };
      }),
    );
  });

  const removeMember: ChannelService["Service"]["removeMember"] = Effect.fn(
    "ChannelService.removeMember",
  )(function* (actor, input) {
    const { channelId } = input.channel;
    return yield* commit("Could not remove the member.", channelId, (sql) =>
      Effect.gen(function* () {
        const { owned } = yield* resolveChannel(sql, input.channel);
        yield* requireActorMember(sql, channelId, actor);
        const removed = yield* removeMemberInTx(sql, channelId, input.member);
        if (removed.length === 0) {
          return yield* fail(`Thread ${input.member.threadId} is not a member of this channel.`, {
            channelId,
          });
        }
        if (!owned) {
          yield* enqueue(sql, channelId, {
            opSeq: 0,
            kind: "remove",
            member: input.member,
            by: actor,
          });
        }
        return {
          result: undefined,
          changes: owned ? removed : [...removed, { _tag: "sync" } as const],
        };
      }),
    );
  });

  const setUserFlag = (column: "muted" | "pinned", channel: ChannelRef, value: boolean) =>
    commit(`Could not change whether the channel is ${column}.`, channel.channelId, (sql) =>
      Effect.gen(function* () {
        yield* resolveChannel(sql, channel);
        yield* sql`
          UPDATE channels SET ${sql(column)} = ${value ? 1 : 0}
          WHERE channel_id = ${channel.channelId}
        `;
        return {
          result: undefined,
          changes: [{ _tag: "shell" as const, channelId: channel.channelId }],
        };
      }),
    );

  const setMuted: ChannelService["Service"]["setMuted"] = Effect.fn("ChannelService.setMuted")(
    function* (channel, muted) {
      return yield* setUserFlag("muted", channel, muted);
    },
  );

  const setPinned: ChannelService["Service"]["setPinned"] = Effect.fn("ChannelService.setPinned")(
    function* (channel, pinned) {
      return yield* setUserFlag("pinned", channel, pinned);
    },
  );

  const remove: ChannelService["Service"]["delete"] = Effect.fn("ChannelService.delete")(
    function* (channel) {
      const { channelId } = channel;
      return yield* commit("Could not delete the channel.", channelId, (sql) =>
        Effect.gen(function* () {
          const { owner } = yield* resolveChannel(sql, channel);
          // An owner keeps its mirrors' cursors, so the next sync tells them it is gone.
          return { result: undefined, changes: yield* dropInTx(sql, channelId, owner) };
        }),
      );
    },
  );

  const markRead: ChannelService["Service"]["markRead"] = Effect.fn("ChannelService.markRead")(
    function* (input) {
      const { channelId } = input.channel;
      return yield* commit("Could not mark the channel read.", channelId, (sql) =>
        Effect.gen(function* () {
          yield* resolveChannel(sql, input.channel);
          const row = yield* readChannelRow(sql, channelId);
          const lastReadSeq = Math.min(input.lastReadSeq ?? row.lastSeq, row.lastSeq);
          yield* sql`
            UPDATE channels SET user_last_read_seq = ${lastReadSeq}
            WHERE channel_id = ${channelId}
          `;
          const event: ChannelEvent = {
            type: "readMarker.moved",
            reader: { kind: "user" },
            lastReadSeq,
          };
          return {
            result: undefined,
            changes: [
              { _tag: "event", channelId, event },
              { _tag: "shell", channelId },
            ],
          };
        }),
      );
    },
  );

  const markUnread: ChannelService["Service"]["markUnread"] = Effect.fn(
    "ChannelService.markUnread",
  )(function* (channel) {
    const { channelId } = channel;
    return yield* commit("Could not mark the channel unread.", channelId, (sql) =>
      Effect.gen(function* () {
        yield* resolveChannel(sql, channel);
        const [row] = yield* sql<{ readonly lastReadSeq: number | null }>`
          UPDATE channels SET user_last_read_seq = (
            SELECT MAX(x.seq) - 1 FROM channel_messages x
            WHERE x.channel_id = ${channelId} AND x.author_kind <> 'user'
          )
          WHERE channel_id = ${channelId} AND user_last_read_seq >= (
            SELECT MAX(x.seq) FROM channel_messages x
            WHERE x.channel_id = ${channelId} AND x.author_kind <> 'user'
          )
          RETURNING user_last_read_seq AS "lastReadSeq"
        `;
        if (row?.lastReadSeq == null) return { result: undefined, changes: [] };
        const event: ChannelEvent = {
          type: "readMarker.moved",
          reader: { kind: "user" },
          lastReadSeq: row.lastReadSeq,
        };
        return {
          result: undefined,
          changes: [
            { _tag: "event", channelId, event },
            { _tag: "shell", channelId },
          ],
        };
      }),
    );
  });

  const advanceReadMarker: ChannelService["Service"]["advanceReadMarker"] = Effect.fn(
    "ChannelService.advanceReadMarker",
  )(function* (input) {
    const { channelId } = input.channel;
    return yield* commit("Could not move the read marker.", channelId, (sql) =>
      Effect.gen(function* () {
        const { owned } = yield* resolveChannel(sql, input.channel);
        const row = yield* readChannelRow(sql, channelId);
        if (!(yield* isMember(sql, channelId, input.member))) {
          return yield* fail(`Thread ${input.member.threadId} is not a member of this channel.`, {
            channelId,
          });
        }
        const lastReadSeq = Math.min(input.lastReadSeq, row.lastSeq);
        const moved = yield* sql`
          UPDATE channel_members SET last_read_seq = ${lastReadSeq}
          WHERE channel_id = ${channelId} AND environment_id = ${input.member.environmentId}
            AND thread_id = ${input.member.threadId} AND last_read_seq < ${lastReadSeq}
          RETURNING 1
        `;
        if (moved.length === 0) return { result: undefined, changes: [] };
        yield* touch(sql, channelId);
        const event: ChannelEvent = {
          type: "readMarker.moved",
          reader: { kind: "agent", ...input.member },
          lastReadSeq,
        };
        return {
          result: undefined,
          changes: [
            { _tag: "event", channelId, event },
            ...(owned ? [] : [{ _tag: "sync" } as const]),
          ],
        };
      }),
    );
  });

  const releaseHold: ChannelService["Service"]["releaseHold"] = Effect.fn(
    "ChannelService.releaseHold",
  )(function* (channel) {
    const { channelId } = channel;
    return yield* commit("Could not release the channel.", channelId, (sql) =>
      Effect.gen(function* () {
        const { owned } = yield* resolveChannel(sql, channel);
        if (owned) return { result: undefined, changes: yield* releaseInTx(sql, channelId) };
        // The hold is the owner's; it lifts here when the owner's state comes back.
        yield* enqueue(sql, channelId, { opSeq: 0, kind: "release" });
        return { result: undefined, changes: [{ _tag: "sync" }] };
      }),
    );
  });

  /** The oldest messages after `after`, bounded like `readPage`. */
  const readPageAfter = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    after: number,
  ) {
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM (
        SELECT *, SUM(length(CAST(text AS BLOB)) + COALESCE(length(CAST(amended_text AS BLOB)), 0)
            + length(tags_json) + COALESCE(length(attachments_json), 0)) OVER (ORDER BY seq) AS running_bytes
        FROM (
          SELECT * FROM channel_messages WHERE channel_id = ${channelId} AND seq > ${after}
          ORDER BY seq LIMIT ${PAGE_MESSAGES}
        )
      )
      WHERE running_bytes <= ${PAGE_BYTES} OR seq = (
        SELECT MIN(seq) FROM channel_messages WHERE channel_id = ${channelId} AND seq > ${after}
      )
      ORDER BY seq
    `.pipe(NodeSqliteClient.readOnly);
    const messages = yield* withReactions(sql, channelId, yield* Effect.forEach(rows, toMessage));
    const oldest = messages[0]?.seq;
    return yield* withRoots(sql, channelId, {
      messages,
      before: oldest !== undefined && oldest > 1 ? oldest : null,
    });
  });

  /** A thread's root and its newest replies before `before`; `before` pages back through them. */
  const readThreadPage = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    seq: number,
    before: number | undefined,
  ) {
    const target = yield* readMessage(sql, channelId, yield* messageIdAt(sql, channelId, seq));
    const root =
      target.replyTo === undefined ? target : yield* readMessage(sql, channelId, target.replyTo.id);
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId} AND reply_to = ${root.id}
        AND seq < ${before ?? Number.MAX_SAFE_INTEGER}
      ORDER BY seq DESC LIMIT ${PAGE_MESSAGES + 1}
    `.pipe(NodeSqliteClient.readOnly);
    const replies = yield* withReactions(
      sql,
      channelId,
      yield* Effect.forEach(rows.slice(0, PAGE_MESSAGES).toReversed(), toMessage),
    );
    return {
      messages: [root, ...replies],
      before: rows.length > PAGE_MESSAGES ? (replies[0]?.seq ?? null) : null,
    };
  });

  const list: ChannelService["Service"]["list"] = Effect.fn("ChannelService.list")(function* () {
    const sql = yield* database;
    return yield* readShells(sql).pipe(storageError("Could not read the channels."));
  });

  const memberChannels: ChannelService["Service"]["memberChannels"] = Effect.fn(
    "ChannelService.memberChannels",
  )(function* (member) {
    const sql = yield* database;
    return yield* Effect.gen(function* () {
      const rows = yield* sql<{
        readonly channelId: string;
        readonly lastReadSeq: number;
        readonly unreadCount: number;
        readonly unreadTagCount: number;
      }>`
        SELECT m.channel_id AS "channelId", m.last_read_seq AS "lastReadSeq",
          (SELECT COUNT(*) FROM channel_messages x
            WHERE x.channel_id = m.channel_id AND x.seq > m.last_read_seq
              AND NOT (x.author_kind = 'agent' AND x.author_environment_id = m.environment_id
                AND x.author_thread_id = m.thread_id)) AS "unreadCount",
          (SELECT COUNT(*) FROM channel_messages x
            WHERE x.channel_id = m.channel_id AND x.seq > m.last_read_seq
              AND EXISTS (SELECT 1 FROM json_each(x.tags_json) t
                WHERE json_extract(t.value, '$.environmentId') = m.environment_id
                  AND json_extract(t.value, '$.threadId') = m.thread_id)) AS "unreadTagCount"
        FROM channel_members m
        WHERE m.environment_id = ${member.environmentId} AND m.thread_id = ${member.threadId}
      `.pipe(NodeSqliteClient.readOnly);
      const result: Array<MemberChannel> = [];
      for (const row of rows) {
        const shell = yield* readShell(sql, ChannelId.make(row.channelId));
        if (shell === undefined) continue;
        result.push({
          shell,
          lastReadSeq: row.lastReadSeq,
          unreadCount: row.unreadCount,
          unreadTagCount: row.unreadTagCount,
        });
      }
      return result;
    }).pipe(storageError("Could not read the channels."));
  });

  const memberRead: ChannelService["Service"]["memberRead"] = Effect.fn(
    "ChannelService.memberRead",
  )(function* (member, input) {
    const { channelId } = input.channel;
    const sql = yield* database;
    const read = yield* Effect.gen(function* () {
      yield* resolveChannel(sql, input.channel);
      const row = yield* readChannelRow(sql, channelId);
      const [state] =
        member === undefined
          ? [{ lastReadSeq: 0 }]
          : yield* sql<{ readonly lastReadSeq: number }>`
              SELECT last_read_seq AS "lastReadSeq" FROM channel_members
              WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
                AND thread_id = ${member.threadId}
            `;
      if (state === undefined) {
        return yield* fail("Only members of the channel can read it.", { channelId });
      }
      const [shell] = yield* sql<{ readonly name: string; readonly description: string }>`
        SELECT name, description FROM channels WHERE channel_id = ${channelId}
      `;
      const page =
        input.thread !== undefined
          ? yield* readThreadPage(sql, channelId, input.thread, input.before)
          : input.unread === true
            ? yield* readPageAfter(sql, channelId, state.lastReadSeq)
            : yield* readPage(sql, channelId, input.before ?? row.lastSeq + 1);
      const newest = page.messages.at(-1)?.seq;
      return {
        name: shell?.name ?? "",
        description: shell?.description ?? "",
        ...page,
        lastReadSeq: state.lastReadSeq,
        more: newest !== undefined && newest < row.lastSeq,
        members: yield* readMembers(sql, channelId),
        formerMembers: yield* readFormerMembers(sql, channelId),
        pins: yield* readPins(sql, channelId),
      };
    }).pipe(storageError("Could not read the channel's messages.", channelId));
    return { ...read, members: yield* Effect.forEach(read.members, withCurrentTitle) };
  });

  const deliveryTriggers: ChannelService["Service"]["deliveryTriggers"] = Stream.fromPubSub(
    changes,
  ).pipe(
    Stream.filterMap((change) =>
      change._tag === "files" ||
      (change._tag === "event" &&
        (change.event.type === "message.posted" ||
          change.event.type === "reactions.changed" ||
          change.event.type === "member.changed" ||
          (change.event.type === "hold.changed" && !change.event.deliveryHeld)))
        ? Result.succeed(change.channelId)
        : Result.fail(change),
    ),
  );

  const userMentions: ChannelService["Service"]["userMentions"] = Effect.map(
    PubSub.subscribe(changes),
    (subscription) =>
      Stream.fromSubscription(subscription).pipe(
        Stream.filterMap((change) =>
          change._tag === "event" &&
          change.event.type === "message.posted" &&
          "kind" in change.event.message.author &&
          change.event.message.author.kind === "agent" &&
          change.event.message.tags.some((tag) => "kind" in tag && tag.kind === "user")
            ? Result.succeed({ channelId: change.channelId, message: change.event.message })
            : Result.fail(change),
        ),
        Stream.mapEffect(({ channelId, message }) =>
          database.pipe(
            Effect.flatMap((sql) => readShell(sql, channelId)),
            Effect.map((shell) =>
              shell === undefined || shell.archived
                ? []
                : [
                    {
                      channel: {
                        ownerEnvironmentId: shell.ownerEnvironmentId,
                        channelId: shell.channelId,
                        name: shell.name,
                      },
                      message,
                    },
                  ],
            ),
            Effect.orElseSucceed(() => []),
          ),
        ),
        Stream.flatMap(Stream.fromIterable),
      ),
  );

  const memberRefs: ChannelService["Service"]["memberRefs"] = Effect.fn(
    "ChannelService.memberRefs",
  )(function* (channelId) {
    const sql = yield* database;
    const rows = yield* sql<{ readonly environmentId: string; readonly threadId: string }>`
      SELECT DISTINCT environment_id AS "environmentId", thread_id AS "threadId"
      FROM channel_members
      ${channelId === undefined ? sql.literal("") : sql`WHERE channel_id = ${channelId}`}
    `.pipe(NodeSqliteClient.readOnly, storageError("Could not read the channel members."));
    return rows.map(memberRef);
  });

  /**
   * Of `messages`, those whose files are still coming from a peer that sends files, with the end
   * of their wait. A mirror gets every file from its owner, which relays those posted elsewhere.
   */
  const filesAwaited = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    owner: EnvironmentId,
    messages: ReadonlyArray<ChannelMessage>,
    nowMs: number,
  ) {
    const awaiting = new Map<string, number>();
    for (const message of messages) {
      const holder = message.attachmentsElsewhere;
      if (holder === undefined || message.amendment?.text === "") continue;
      const source = owner === localEnvironmentId ? holder : owner;
      const [transfer] = yield* sql<{
        readonly since: string | null;
        readonly failed: number;
        readonly takesFiles: number | null;
      }>`
        SELECT MIN(t.since) AS "since", MAX(t.state = 'failed') AS "failed",
          (SELECT takes_files FROM channel_peers WHERE environment_id = ${source}) AS "takesFiles"
        FROM channel_file_transfers t WHERE t.message_id = ${message.id}
      `.pipe(NodeSqliteClient.readOnly);
      if (transfer?.since == null || transfer.failed === 1 || transfer.takesFiles !== 1) continue;
      const until = Date.parse(transfer.since) + FILES_WAIT_MS;
      if (until > nowMs) awaiting.set(message.id, until);
    }
    return awaiting;
  });

  /** The whole threads of the replies among `messages`, by root id, each oldest first. */
  const readThreads = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messages: ReadonlyArray<ChannelMessage>,
  ) {
    const threads = new Map<string, Array<ChannelMessage>>();
    const rootIds = new Set<string>();
    for (const message of messages) {
      if (message.replyTo !== undefined) rootIds.add(message.replyTo.id);
    }
    if (rootIds.size === 0) return threads;
    const ids = yield* encodeIds([...rootIds]);
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId}
        AND (message_id IN (SELECT value FROM json_each(${ids}))
          OR reply_to IN (SELECT value FROM json_each(${ids})))
      ORDER BY seq
    `.pipe(NodeSqliteClient.readOnly);
    for (const message of yield* Effect.forEach(rows, toMessage)) {
      const rootId = message.replyTo?.id ?? message.id;
      const thread = threads.get(rootId);
      if (thread) thread.push(message);
      else threads.set(rootId, [message]);
    }
    return threads;
  });

  const pendingDelivery: ChannelService["Service"]["pendingDelivery"] = Effect.fn(
    "ChannelService.pendingDelivery",
  )(function* (member) {
    const sql = yield* database;
    const nowMs = yield* Clock.currentTimeMillis;
    const pending = yield* Effect.gen(function* () {
      const rows = yield* sql<{
        readonly channelId: string;
        readonly ownerEnvironmentId: string;
        readonly name: string;
        readonly description: string;
        readonly deliveryHeld: number;
        readonly permissionLevel: string;
        readonly lastSeq: number;
        readonly lastReadSeq: number;
        readonly joinedAt: string;
        readonly invitedByJson: string | null;
        readonly reactionsDeliveredId: number;
      }>`
        SELECT c.channel_id AS "channelId", c.owner_environment_id AS "ownerEnvironmentId",
          c.name, c.description, c.delivery_held AS "deliveryHeld",
          c.permission_level AS "permissionLevel", c.last_seq AS "lastSeq",
          m.last_read_seq AS "lastReadSeq", m.joined_at AS "joinedAt",
          m.invited_by_json AS "invitedByJson",
          m.reactions_delivered_id AS "reactionsDeliveredId"
        FROM channel_members m JOIN channels c ON c.channel_id = m.channel_id
        WHERE m.environment_id = ${member.environmentId} AND m.thread_id = ${member.threadId}
        ORDER BY c.created_at, c.channel_id
      `.pipe(NodeSqliteClient.readOnly);
      return yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const messageRows =
            row.lastReadSeq >= row.lastSeq
              ? []
              : yield* sql<MessageRow>`
                  SELECT ${sql.literal(messageColumns)} FROM channel_messages
                  WHERE channel_id = ${row.channelId} AND seq > ${row.lastReadSeq}
                  ORDER BY seq LIMIT ${PENDING_MESSAGES}
                `.pipe(NodeSqliteClient.readOnly);
          const messages = yield* Effect.forEach(messageRows, toMessage);
          const awaitingFiles = yield* filesAwaited(
            sql,
            EnvironmentId.make(row.ownerEnvironmentId),
            messages,
            nowMs,
          );
          const earlierRows =
            row.invitedByJson === null || row.lastReadSeq === 0
              ? []
              : yield* sql<MessageRow>`
                  SELECT ${sql.literal(messageColumns)} FROM channel_messages
                  WHERE channel_id = ${row.channelId} AND seq <= ${row.lastReadSeq}
                  ORDER BY seq DESC LIMIT ${INVITE_CONTEXT_MESSAGES}
                `.pipe(NodeSqliteClient.readOnly);
          let earlierBytes = 0;
          const earlier = yield* Effect.forEach(
            earlierRows
              .filter((message) => {
                earlierBytes += (message.amendedText ?? message.text).length;
                return earlierBytes <= INVITE_CONTEXT_CHARS;
              })
              .toReversed(),
            toMessage,
          );
          const threads = yield* readThreads(sql, ChannelId.make(row.channelId), [
            ...messages,
            ...earlier,
          ]);
          const members = yield* readMembers(sql, ChannelId.make(row.channelId));
          const formerMembers = yield* readFormerMembers(sql, ChannelId.make(row.channelId));
          const reactionRows = yield* sql<ReactionRow & { readonly messageText: string }>`
            SELECT r.reaction_id AS "reactionId", r.message_id AS "messageId",
              r.reactor_kind AS "reactorKind", r.reactor_environment_id AS "reactorEnvironmentId",
              r.reactor_thread_id AS "reactorThreadId", r.kind, r.created_at AS "createdAt",
              COALESCE(x.amended_text, x.text) AS "messageText"
            FROM channel_reactions r
            JOIN channel_messages x ON x.channel_id = r.channel_id AND x.message_id = r.message_id
            WHERE r.channel_id = ${row.channelId} AND r.reaction_id > ${row.reactionsDeliveredId}
              AND x.author_kind = 'agent' AND x.author_environment_id = ${member.environmentId}
              AND x.author_thread_id = ${member.threadId}
              AND r.reactor_key <> ${memberKey(member)}
            ORDER BY r.reaction_id LIMIT ${PENDING_MESSAGES}
          `.pipe(NodeSqliteClient.readOnly);
          const reactions = reactionRows.flatMap((reaction): ReadonlyArray<PendingReaction> => {
            const kind = reaction.kind;
            return isReactionKind(kind)
              ? [
                  {
                    reactionId: reaction.reactionId,
                    kind,
                    reactor: reactorOf(reaction),
                    messageId: ChannelMessageId.make(reaction.messageId),
                    messageText: reaction.messageText,
                  },
                ]
              : [];
          });
          return {
            members,
            formerMembers,
            threads,
            reactionsDeliveredId: row.reactionsDeliveredId,
            reactions,
            awaitingFiles,
            channel: {
              ownerEnvironmentId: EnvironmentId.make(row.ownerEnvironmentId),
              channelId: ChannelId.make(row.channelId),
            },
            name: row.name,
            description: row.description,
            deliveryHeld: row.deliveryHeld === 1,
            permissionLevel: yield* decodeRuntimeMode(row.permissionLevel),
            joinedAt: row.joinedAt,
            lastReadSeq: row.lastReadSeq,
            invitedBy:
              row.invitedByJson === null ? null : yield* decodeParticipant(row.invitedByJson),
            earlier,
            earlierCount: row.invitedByJson === null ? 0 : row.lastReadSeq,
            messages,
            more: (messages.at(-1)?.seq ?? row.lastReadSeq) < row.lastSeq,
          };
        }),
      );
    }).pipe(storageError("Could not read the member's undelivered messages."));
    return yield* Effect.forEach(pending, (entry): Effect.Effect<PendingChannelDelivery> =>
      Effect.forEach(entry.members, withCurrentTitle).pipe(
        Effect.map((members) => ({ ...entry, members })),
      ),
    );
  });

  const recordDelivery: ChannelService["Service"]["recordDelivery"] = Effect.fn(
    "ChannelService.recordDelivery",
  )(function* (member, delivered) {
    if (delivered.length === 0) return;
    return yield* commit("Could not record the delivery.", undefined, (sql) =>
      Effect.gen(function* () {
        const changes: Array<ChannelChange> = [];
        for (const entry of delivered) {
          const moved = yield* sql<{ readonly lastReadSeq: number }>`
            UPDATE channel_members SET last_read_seq = ${entry.throughSeq}
            WHERE channel_id = ${entry.channelId} AND environment_id = ${member.environmentId}
              AND thread_id = ${member.threadId} AND last_read_seq < ${entry.throughSeq}
            RETURNING last_read_seq AS "lastReadSeq"
          `;
          if (entry.reactionsThrough !== undefined) {
            const [cursor] = yield* sql<{ readonly from: number }>`
              SELECT reactions_delivered_id AS "from" FROM channel_members
              WHERE channel_id = ${entry.channelId} AND environment_id = ${member.environmentId}
                AND thread_id = ${member.threadId}
            `;
            if (cursor !== undefined && cursor.from < entry.reactionsThrough) {
              yield* sql`
                UPDATE channel_members SET reactions_delivered_id = ${entry.reactionsThrough}
                WHERE channel_id = ${entry.channelId} AND environment_id = ${member.environmentId}
                  AND thread_id = ${member.threadId}
              `;
              changes.push(
                ...(yield* reactionsReachedInTx(
                  sql,
                  entry.channelId,
                  member,
                  cursor.from,
                  entry.reactionsThrough,
                )),
              );
            }
          }
          if (entry.invite) {
            yield* sql`
              UPDATE channel_members SET invited_by_json = NULL
              WHERE channel_id = ${entry.channelId} AND environment_id = ${member.environmentId}
                AND thread_id = ${member.threadId}
            `;
          }
          if (moved.length > 0) {
            yield* touch(sql, entry.channelId);
            changes.push(
              {
                _tag: "event",
                channelId: entry.channelId,
                event: {
                  type: "readMarker.moved",
                  reader: { kind: "agent", ...member },
                  lastReadSeq: entry.throughSeq,
                },
              },
              { _tag: "sync" },
            );
          }
        }
        return { result: undefined, changes };
      }),
    );
  });

  /** The messages of `author` whose reactions just reached it, as they show now. */
  const reactionsReachedInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    author: ChannelMemberRef,
    from: number,
    through: number,
  ) {
    const rows = yield* sql<{ readonly id: string }>`
      SELECT DISTINCT r.message_id AS "id" FROM channel_reactions r
      JOIN channel_messages x ON x.channel_id = r.channel_id AND x.message_id = r.message_id
      WHERE r.channel_id = ${channelId} AND r.reaction_id > ${from}
        AND r.reaction_id <= ${through} AND x.author_kind = 'agent'
        AND x.author_environment_id = ${author.environmentId}
        AND x.author_thread_id = ${author.threadId}
    `;
    const changes: Array<ChannelChange> = [];
    for (const row of rows) {
      const message: ChannelMessage = yield* readMessage(
        sql,
        channelId,
        ChannelMessageId.make(row.id),
      );
      changes.push({
        _tag: "event",
        channelId,
        event: {
          type: "reactions.changed",
          messageId: message.id,
          seq: message.seq,
          reactions: message.reactions ?? [],
        },
      });
    }
    return changes;
  });

  const refreshMemberTitle: ChannelService["Service"]["refreshMemberTitle"] = Effect.fn(
    "ChannelService.refreshMemberTitle",
  )(function* (member, title) {
    const sql = yield* database;
    // Most metadata updates leave the title alone; only a real rename takes the writer.
    const stale = yield* sql`
      SELECT 1 FROM channel_members
      WHERE environment_id = ${member.environmentId} AND thread_id = ${member.threadId}
        AND title <> ${title}
      UNION ALL
      SELECT 1 FROM channel_former_members
      WHERE environment_id = ${member.environmentId} AND thread_id = ${member.threadId}
        AND title <> ${title}
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, storageError("Could not read the channel members."));
    if (stale.length === 0) return;
    return yield* commit("Could not keep the thread's title.", undefined, (sql) =>
      Effect.gen(function* () {
        // A mirror resends the member's marker, which carries the title to the owner.
        const renamed = yield* sql<{
          readonly channelId: string;
          readonly lastReadSeq: number;
          readonly owner: string;
        }>`
          UPDATE channel_members SET title = ${title},
            synced_read_seq = CASE WHEN (SELECT owner_environment_id FROM channels c
              WHERE c.channel_id = channel_members.channel_id) = ${localEnvironmentId}
              THEN synced_read_seq ELSE -1 END
          WHERE environment_id = ${member.environmentId} AND thread_id = ${member.threadId}
            AND title <> ${title}
          RETURNING channel_id AS "channelId", last_read_seq AS "lastReadSeq",
            (SELECT owner_environment_id FROM channels c
              WHERE c.channel_id = channel_members.channel_id) AS "owner"
        `;
        const formerRenamed = yield* sql<FormerMemberRow & { readonly channelId: string }>`
          UPDATE channel_former_members SET title = ${title}
          WHERE environment_id = ${member.environmentId} AND thread_id = ${member.threadId}
            AND title <> ${title} AND channel_id IN (SELECT channel_id FROM channels
              WHERE owner_environment_id = ${localEnvironmentId})
          RETURNING channel_id AS "channelId", environment_id AS "environmentId",
            thread_id AS "threadId", title, left_at AS "leftAt"
        `;
        const changes: Array<ChannelChange> = [];
        for (const row of renamed) {
          const channelId = ChannelId.make(row.channelId);
          if (row.owner === localEnvironmentId) yield* touch(sql, channelId);
          changes.push({
            _tag: "event",
            channelId,
            event: {
              type: "member.changed",
              member: { ...member, title, lastReadSeq: row.lastReadSeq },
            },
          });
        }
        for (const row of formerRenamed) {
          const channelId = ChannelId.make(row.channelId);
          yield* touch(sql, channelId);
          changes.push({
            _tag: "event",
            channelId,
            event: { type: "member.removed", member, former: toFormerMember(row) },
          });
        }
        if (renamed.some((row) => row.owner !== localEnvironmentId)) changes.push({ _tag: "sync" });
        return { result: undefined, changes };
      }),
    );
  });

  const removeThreadMemberships: ChannelService["Service"]["removeThreadMemberships"] = Effect.fn(
    "ChannelService.removeThreadMemberships",
  )(function* (member, keepLevel) {
    return yield* commit("Could not remove the thread from its channels.", undefined, (sql) =>
      Effect.gen(function* () {
        const removed = yield* sql<{
          readonly channelId: string;
          readonly owner: string;
          readonly title: string;
          readonly reactionsDeliveredId: number;
        }>`
          DELETE FROM channel_members
          WHERE environment_id = ${member.environmentId} AND thread_id = ${member.threadId}
            ${
              keepLevel === undefined
                ? sql.literal("")
                : sql`AND channel_id IN (SELECT channel_id FROM channels
                    WHERE permission_level <> ${keepLevel})`
            }
          RETURNING channel_id AS "channelId", title,
            reactions_delivered_id AS "reactionsDeliveredId",
            (SELECT owner_environment_id FROM channels c
              WHERE c.channel_id = channel_members.channel_id) AS "owner"
        `;
        const changes: Array<ChannelChange> = [];
        for (const row of removed) {
          const channelId = ChannelId.make(row.channelId);
          const former = yield* rememberFormerInTx(sql, channelId, { ...member, ...row });
          if (row.owner === localEnvironmentId) yield* touch(sql, channelId);
          else {
            yield* enqueue(sql, channelId, {
              opSeq: 0,
              kind: "remove",
              member,
              by: { kind: "agent", ...member },
              reason:
                keepLevel === undefined
                  ? "The thread no longer exists."
                  : `The thread now runs in ${keepLevel} mode.`,
            });
          }
          changes.push(
            {
              _tag: "event",
              channelId,
              event: {
                type: "member.removed",
                member: { environmentId: member.environmentId, threadId: member.threadId },
                former,
              },
            },
            { _tag: "shell", channelId },
            { _tag: "sync" },
          );
        }
        return { result: removed.map((row) => ChannelId.make(row.channelId)), changes };
      }),
    );
  });

  /** Messages as the sync carries them, each with its reactions and when they were added. */
  const syncMessages = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    rows: ReadonlyArray<MessageRow>,
  ) {
    const byMessage = yield* reactionRowsByMessage(
      sql,
      channelId,
      rows.map((row) => row.id),
    );
    return yield* Effect.forEach(rows, (row) =>
      toMessage(row).pipe(
        Effect.map(({ attachmentsElsewhere, ...message }) => ({
          ...message,
          ...(message.attachments === undefined
            ? {}
            : { attachmentsOn: attachmentsElsewhere ?? localEnvironmentId }),
          reactions: groupReactions(byMessage.get(row.id) ?? []).map(({ kind, rows: of }) => ({
            kind,
            by: of.map((reaction) => ({ reactor: reactorOf(reaction), at: reaction.createdAt })),
          })),
        })),
      ),
    );
  });

  /** The user's posts queued here for a linked owner, as the channel view shows them. */
  const readPendingPosts = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
  ) {
    const posts: Array<ChannelMessage> = [];
    for (const op of yield* readPendingOps(sql, channelId)) {
      if (op.kind !== "post" || op.author.kind !== "user") continue;
      const [root] =
        op.replyTo === undefined
          ? []
          : yield* sql<{ readonly seq: number }>`
              SELECT seq FROM channel_messages
              WHERE channel_id = ${channelId} AND message_id = ${op.replyTo}
            `;
      posts.push({
        id: op.messageId,
        seq: 0,
        author: op.author,
        text: op.text,
        tags: [],
        createdAt: op.createdAt,
        ...(op.attachments === undefined ? {} : { attachments: op.attachments }),
        ...(op.replyTo === undefined || root === undefined
          ? {}
          : { replyTo: { id: op.replyTo, seq: root.seq } }),
        ...(op.via === undefined ? {} : { via: op.via }),
      });
    }
    return posts;
  });

  /** As owner: one channel's delta for `peer`, or undefined when it has nothing new. */
  const ownedDelta = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    peer: ChannelPeer,
    cursor: {
      readonly channelId: string;
      readonly afterSeq: number;
      readonly revision: number;
      readonly opsThrough: number;
      readonly opsPending: number;
    },
    changes: Array<ChannelChange>,
  ) {
    const channelId = ChannelId.make(cursor.channelId);
    const [row] = yield* sql<{
      readonly name: string;
      readonly description: string;
      readonly permissionLevel: string;
      readonly createdAt: string;
      readonly archivedAt: string | null;
      readonly deliveryHeld: number;
      readonly latestMessageAt: string | null;
      readonly revision: number;
    }>`
      SELECT name, description, permission_level AS "permissionLevel", created_at AS "createdAt",
        archived_at AS "archivedAt", delivery_held AS "deliveryHeld",
        latest_message_at AS "latestMessageAt", revision
      FROM channels WHERE channel_id = ${channelId} AND owner_environment_id = ${localEnvironmentId}
    `;
    const [keep] = yield* sql<{ readonly keep: number }>`
      SELECT keep FROM channel_peer_cursors
      WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
    `;
    const members =
      row === undefined
        ? []
        : yield* sql<
            MemberRow & { readonly joinedAt: string; readonly invitedByJson: string | null }
          >`
            SELECT environment_id AS "environmentId", thread_id AS "threadId", title,
              last_read_seq AS "lastReadSeq", joined_at AS "joinedAt",
              invited_by_json AS "invitedByJson"
            FROM channel_members WHERE channel_id = ${channelId}
            ORDER BY joined_at, thread_id
          `;
    let removed: string | undefined;
    if (row === undefined) removed = "The channel was deleted.";
    else if (!levelWithin(row.permissionLevel, peer.access)) {
      removed = aboveLink(row.permissionLevel, peer.access);
      for (const member of members.filter((m) => m.environmentId === peer.environmentId)) {
        changes.push(...(yield* removeMemberInTx(sql, channelId, memberRef(member))));
      }
    } else if (
      keep?.keep !== 1 &&
      !members.some((member) => member.environmentId === peer.environmentId)
    ) {
      removed = "No thread of that environment is a member any more.";
    }
    if (removed !== undefined || row === undefined) {
      yield* sql`
        DELETE FROM channel_peer_cursors
        WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
      `;
      return {
        channelId,
        removed: removed ?? "The channel was deleted.",
        messages: [],
        opsThrough: cursor.opsThrough,
      } satisfies ChannelSyncOwned;
    }
    if (row.revision === cursor.revision && cursor.opsPending === 0) return undefined;
    const fresh = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId} AND seq > ${cursor.afterSeq}
      ORDER BY seq LIMIT ${SYNC_MESSAGES}
    `;
    let bytes = 0;
    const sent: Array<MessageRow> = [];
    for (const message of fresh) {
      bytes += message.text.length + (message.amendedText?.length ?? 0) + message.tagsJson.length;
      if (bytes > SYNC_BYTES && sent.length > 0) break;
      sent.push(message);
    }
    const amended = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM channel_messages
      WHERE channel_id = ${channelId} AND seq <= ${cursor.afterSeq}
        AND revision > ${cursor.revision}
      ORDER BY seq
    `;
    const more = sent.length < fresh.length || fresh.length === SYNC_MESSAGES;
    return {
      channelId,
      state: {
        name: row.name,
        description: row.description,
        permissionLevel: yield* decodeRuntimeMode(row.permissionLevel),
        createdAt: row.createdAt,
        archived: row.archivedAt !== null,
        deliveryHeld: row.deliveryHeld === 1,
        latestMessageAt: row.latestMessageAt,
        members: yield* Effect.forEach(members, (member) =>
          Effect.gen(function* () {
            return {
              ...memberRef(member),
              title: member.title,
              lastReadSeq: member.lastReadSeq,
              joinedAt: member.joinedAt,
              invitedBy:
                member.invitedByJson === null
                  ? null
                  : yield* decodeParticipant(member.invitedByJson),
            };
          }),
        ),
        formerMembers: yield* readFormerMembers(sql, channelId),
        pins: yield* Effect.forEach(
          yield* sql<{
            readonly messageId: string;
            readonly pinnedByJson: string;
            readonly pinnedAt: string;
          }>`
            SELECT message_id AS "messageId", pinned_by_json AS "pinnedByJson",
              pinned_at AS "pinnedAt"
            FROM channel_pins WHERE channel_id = ${channelId}
            ORDER BY pinned_at, rowid
          `,
          (pin) =>
            decodeParticipant(pin.pinnedByJson).pipe(
              Effect.map((by) => ({
                messageId: ChannelMessageId.make(pin.messageId),
                by,
                at: pin.pinnedAt,
              })),
            ),
        ),
      },
      messages: yield* syncMessages(sql, channelId, [...amended, ...sent]),
      ...(more ? {} : { revision: row.revision }),
      opsThrough: cursor.opsThrough,
    } satisfies ChannelSyncOwned;
  });

  /** Whether a channel here is shared with `peer`, by the rules that decide what syncs to it. */
  const sharedWith = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: string,
    peer: ChannelPeer,
  ) {
    const [row] = yield* sql<{
      readonly ownerEnvironmentId: string;
      readonly permissionLevel: string;
      readonly shared: number;
    }>`
      SELECT owner_environment_id AS "ownerEnvironmentId", permission_level AS "permissionLevel",
        (EXISTS (SELECT 1 FROM channel_members m
            WHERE m.channel_id = c.channel_id AND m.environment_id = ${peer.environmentId})
          OR EXISTS (SELECT 1 FROM channel_peer_cursors p
            WHERE p.channel_id = c.channel_id AND p.environment_id = ${peer.environmentId}
              AND p.keep = 1)) AS "shared"
      FROM channels c WHERE c.channel_id = ${channelId}
    `.pipe(NodeSqliteClient.readOnly);
    if (row === undefined || !levelWithin(row.permissionLevel, peer.access)) return false;
    return (
      row.ownerEnvironmentId === peer.environmentId ||
      (row.ownerEnvironmentId === localEnvironmentId && row.shared === 1)
    );
  });

  /**
   * The files this side lacks and `peer` holds, newest messages first: a mirror's from its owner,
   * an owner's from the mirror its member posted them on. Each continues where it stopped.
   */
  const wantedFiles = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, peer: ChannelPeer) {
    const [takes] = yield* sql<{ readonly takesFiles: number }>`
      SELECT takes_files AS "takesFiles" FROM channel_peers
      WHERE environment_id = ${peer.environmentId}
    `;
    if (takes?.takesFiles !== 1) return [];
    const rows = yield* sql<{
      readonly channelId: string;
      readonly messageId: string;
      readonly attachmentsJson: string;
    }>`
      SELECT m.channel_id AS "channelId", m.message_id AS "messageId",
        m.attachments_json AS "attachmentsJson"
      FROM channel_messages m JOIN channels c ON c.channel_id = m.channel_id
      WHERE m.attachments_on = ${peer.environmentId} AND m.attachments_json IS NOT NULL
        AND (c.owner_environment_id = ${peer.environmentId}
          OR c.owner_environment_id = ${localEnvironmentId})
        AND (m.amended_at IS NULL OR m.amended_text <> '')
        AND NOT EXISTS (SELECT 1 FROM channel_file_transfers t
          WHERE t.message_id = m.message_id AND t.state = 'failed')
      ORDER BY m.created_at DESC, m.seq DESC LIMIT ${SYNC_FILE_WANTS}
    `;
    const wants: Array<ChannelSyncFiles["wants"][number]> = [];
    for (const row of rows) {
      const transfers = new Map(
        (yield* sql<{
          readonly attachmentId: string;
          readonly receivedBytes: number;
          readonly state: string;
        }>`
          SELECT attachment_id AS "attachmentId", received_bytes AS "receivedBytes", state
          FROM channel_file_transfers WHERE message_id = ${row.messageId}
        `).map((transfer) => [transfer.attachmentId, transfer]),
      );
      for (const attachment of yield* decodeAttachments(row.attachmentsJson)) {
        const transfer = transfers.get(attachment.id);
        if (transfer?.state === "done" || wants.length >= SYNC_FILE_WANTS) continue;
        wants.push({
          channelId: ChannelId.make(row.channelId),
          messageId: ChannelMessageId.make(row.messageId),
          attachmentId: attachment.id,
          offset: transfer?.receivedBytes ?? 0,
        });
      }
    }
    return wants;
  });

  /**
   * Pieces of the files `peer` asked for, at most `SYNC_FILE_BYTES` in all; the rest is asked for
   * again. A file this side does not hold, or does not share with the peer, is answered missing.
   */
  const serveFiles = Effect.fnUntraced(function* (
    peer: ChannelPeer,
    wants: ChannelSyncFiles["wants"],
  ) {
    const sql = yield* database;
    const chunks: Array<ChannelSyncFiles["chunks"][number]> = [];
    const missing: Array<ChannelSyncFiles["missing"][number]> = [];
    let budget = SYNC_FILE_BYTES;
    for (const { offset, ...file } of wants.slice(0, SYNC_FILE_WANTS)) {
      if (budget <= 0) break;
      const allowed =
        isChannelAttachmentId(file.channelId, file.attachmentId) &&
        (yield* sharedWith(sql, file.channelId, peer).pipe(
          storageError("Could not read the channel.", file.channelId),
        ));
      const chunk = allowed
        ? yield* withStorage(readChannelAttachmentChunk(file.attachmentId, offset, budget)).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("A channel file could not be read for a linked environment", {
                attachmentId: file.attachmentId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          )
        : undefined;
      if (chunk === undefined) {
        missing.push(file);
        continue;
      }
      budget -= chunk.data.byteLength;
      chunks.push({
        ...file,
        offset,
        size: chunk.size,
        data: Base64.encode(chunk.data),
        ...(chunk.sha256 === undefined ? {} : { sha256: chunk.sha256 }),
      });
    }
    return { chunks, missing };
  });

  /**
   * Once every file of a message arrived, it shows and delivers here like a local one; an owner
   * sends it again so its mirrors fetch the files from it.
   */
  const filesArrivedInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messageId: ChannelMessageId,
  ) {
    const [row] = yield* sql<{ readonly attachmentsJson: string }>`
      SELECT attachments_json AS "attachmentsJson" FROM channel_messages
      WHERE channel_id = ${channelId} AND message_id = ${messageId}
        AND attachments_json IS NOT NULL AND attachments_on IS NOT NULL
    `;
    if (row === undefined) return [];
    const done = new Set(
      (yield* sql<{ readonly attachmentId: string }>`
        SELECT attachment_id AS "attachmentId" FROM channel_file_transfers
        WHERE message_id = ${messageId} AND state = 'done'
      `).map((transfer) => transfer.attachmentId),
    );
    const attachments = yield* decodeAttachments(row.attachmentsJson);
    if (!attachments.every((attachment) => done.has(attachment.id))) return [];
    const revision = yield* touch(sql, channelId);
    yield* sql`
      UPDATE channel_messages SET attachments_on = NULL,
        revision = CASE WHEN ${revision} > 0 THEN ${revision} ELSE revision END
      WHERE channel_id = ${channelId} AND message_id = ${messageId}
    `;
    const message = yield* readMessage(sql, channelId, messageId);
    return [
      { _tag: "event", channelId, event: { type: "message.amended", message } },
      { _tag: "files", channelId },
    ] satisfies ReadonlyArray<ChannelChange>;
  });

  /**
   * One piece of a file this side asked `peer` for. A piece that does not continue the file is
   * ignored (a replay); one that ends it makes the file visible only when its size and hash match.
   */
  const acceptChunk = Effect.fnUntraced(function* (
    peer: ChannelPeer,
    chunk: ChannelSyncFiles["chunks"][number],
  ) {
    const sql = yield* database;
    const { channelId, messageId, attachmentId } = chunk;
    const expected = yield* Effect.gen(function* () {
      const [row] = yield* sql<{
        readonly attachmentsJson: string | null;
        readonly attachmentsOn: string | null;
        readonly ownerEnvironmentId: string;
      }>`
        SELECT m.attachments_json AS "attachmentsJson", m.attachments_on AS "attachmentsOn",
          c.owner_environment_id AS "ownerEnvironmentId"
        FROM channel_messages m JOIN channels c ON c.channel_id = m.channel_id
        WHERE m.channel_id = ${channelId} AND m.message_id = ${messageId}
      `;
      if (
        row === undefined ||
        row.attachmentsJson === null ||
        row.attachmentsOn !== peer.environmentId ||
        (row.ownerEnvironmentId !== peer.environmentId &&
          row.ownerEnvironmentId !== localEnvironmentId)
      ) {
        return undefined;
      }
      const attachment = (yield* decodeAttachments(row.attachmentsJson)).find(
        (candidate) => candidate.id === attachmentId,
      );
      if (attachment === undefined) return undefined;
      const [transfer] = yield* sql<{
        readonly receivedBytes: number;
        readonly attempts: number;
        readonly state: string;
      }>`
        SELECT received_bytes AS "receivedBytes", attempts, state FROM channel_file_transfers
        WHERE attachment_id = ${attachmentId}
      `;
      return {
        attachment,
        received: transfer?.receivedBytes ?? 0,
        attempts: transfer?.attempts ?? 0,
        state: transfer?.state ?? "receiving",
      };
    }).pipe(storageError("Could not read a file transfer.", channelId));
    if (
      expected === undefined ||
      expected.state !== "receiving" ||
      chunk.offset !== expected.received
    ) {
      return;
    }
    const { attachment } = expected;
    const bytes = Result.getOrUndefined(Base64.decode(chunk.data));
    const end = chunk.offset + (bytes?.byteLength ?? 0);
    let outcome: "done" | "corrupt" | number = "corrupt";
    if (bytes !== undefined && chunk.size === attachment.sizeBytes && end <= chunk.size) {
      const held = yield* withStorage(
        writeChannelAttachmentChunk(attachment, chunk.offset, bytes),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (held !== undefined && held !== end) outcome = 0;
      else if (held !== undefined && end < chunk.size) outcome = end;
      else if (held !== undefined && chunk.sha256 !== undefined) {
        const kept = yield* withStorage(
          completeChannelAttachment(attachment, chunk.size, chunk.sha256),
        ).pipe(Effect.orElseSucceed(() => false));
        if (kept) outcome = "done";
      }
    }
    if (outcome === "corrupt") {
      yield* Effect.logWarning("A channel file from a linked environment was discarded", {
        attachmentId,
        environmentId: peer.environmentId,
        attempt: expected.attempts + 1,
      });
      yield* withStorage(discardPartialChannelAttachment(attachment)).pipe(Effect.ignore);
    }
    const attempts = expected.attempts + (outcome === "corrupt" ? 1 : 0);
    const state =
      outcome === "done" ? "done" : attempts >= SYNC_FILE_ATTEMPTS ? "failed" : "receiving";
    const received = outcome === "done" ? chunk.size : outcome === "corrupt" ? 0 : outcome;
    yield* commit("Could not record a received file.", channelId, (sql) =>
      Effect.gen(function* () {
        const since = yield* now;
        yield* sql`
          INSERT INTO channel_file_transfers (attachment_id, channel_id, message_id,
            received_bytes, attempts, state, since)
          VALUES (${attachmentId}, ${channelId}, ${messageId}, ${received}, ${attempts},
            ${state}, ${since})
          ON CONFLICT (attachment_id) DO UPDATE SET received_bytes = excluded.received_bytes,
            attempts = excluded.attempts, state = excluded.state
        `;
        return {
          result: undefined,
          changes: state === "done" ? yield* filesArrivedInTx(sql, channelId, messageId) : [],
        };
      }),
    );
  });

  /** Files `peer` cannot give: this side stops asking, and delivery stops waiting for them. */
  const recordMissingFiles = Effect.fnUntraced(function* (
    peer: ChannelPeer,
    missing: ChannelSyncFiles["missing"],
  ) {
    if (missing.length === 0) return;
    yield* commit("Could not record a missing file.", undefined, (sql) =>
      Effect.gen(function* () {
        const since = yield* now;
        for (const file of missing) {
          yield* sql`
            INSERT INTO channel_file_transfers (attachment_id, channel_id, message_id, state, since)
            SELECT ${file.attachmentId}, ${file.channelId}, ${file.messageId}, 'failed', ${since}
            WHERE EXISTS (SELECT 1 FROM channel_messages
              WHERE channel_id = ${file.channelId} AND message_id = ${file.messageId}
                AND attachments_on = ${peer.environmentId})
            ON CONFLICT (attachment_id) DO UPDATE SET state = 'failed'
          `;
          yield* Effect.logInfo("A linked environment does not have a channel file", {
            attachmentId: file.attachmentId,
            environmentId: peer.environmentId,
          });
        }
        return { result: undefined, changes: [] };
      }),
    );
  });

  const prepare: ChannelService["Service"]["sync"]["prepare"] = Effect.fn(
    "ChannelService.syncPrepare",
  )(function* (peer, carry) {
    const { refused } = carry;
    // Files are read before the transaction, which they would hold open for as long.
    const served = carry.wants === undefined ? undefined : yield* serveFiles(peer, carry.wants);
    return yield* commit("Could not prepare the channel sync.", undefined, (sql) =>
      Effect.gen(function* () {
        const changes: Array<ChannelChange> = [];
        // As owner: every channel with members there, and those it was last told about.
        yield* sql`
          INSERT INTO channel_peer_cursors (channel_id, environment_id)
          SELECT DISTINCT m.channel_id, ${peer.environmentId} FROM channel_members m
            JOIN channels c ON c.channel_id = m.channel_id
          WHERE m.environment_id = ${peer.environmentId}
            AND c.owner_environment_id = ${localEnvironmentId}
          ON CONFLICT DO NOTHING
        `;
        const cursors = yield* sql<{
          readonly channelId: string;
          readonly afterSeq: number;
          readonly revision: number;
          readonly opsThrough: number;
          readonly opsPending: number;
        }>`
          SELECT channel_id AS "channelId", after_seq AS "afterSeq", revision,
            ops_through AS "opsThrough", ops_pending AS "opsPending"
          FROM channel_peer_cursors WHERE environment_id = ${peer.environmentId}
          ORDER BY channel_id
        `;
        const owned: Array<ChannelSyncOwned> = [];
        for (const cursor of cursors) {
          const delta = yield* ownedDelta(sql, peer, cursor, changes);
          if (delta !== undefined) owned.push(delta);
        }
        // As mirror: every channel that environment owns here, with what waits for it.
        const mirrors = yield* sql<{
          readonly channelId: string;
          readonly lastSeq: number;
          readonly syncRevision: number;
        }>`
          SELECT channel_id AS "channelId", last_seq AS "lastSeq", sync_revision AS "syncRevision"
          FROM channels WHERE owner_environment_id = ${peer.environmentId}
          ORDER BY channel_id
        `;
        const mirrored: Array<ChannelSyncMirrored> = [];
        for (const mirror of mirrors) {
          const channelId = ChannelId.make(mirror.channelId);
          const opRows = yield* sql<{ readonly opSeq: number; readonly opJson: string }>`
            SELECT op_seq AS "opSeq", op_json AS "opJson" FROM channel_outbox
            WHERE channel_id = ${channelId} ORDER BY op_seq LIMIT ${SYNC_OPS}
          `;
          const ops = yield* Effect.forEach(opRows, (row) =>
            decodeOp(row.opJson).pipe(Effect.map((op) => ({ ...op, opSeq: row.opSeq }))),
          );
          const markerRows = yield* sql<MemberRow>`
            SELECT environment_id AS "environmentId", thread_id AS "threadId", title,
              last_read_seq AS "lastReadSeq"
            FROM channel_members
            WHERE channel_id = ${channelId} AND environment_id = ${localEnvironmentId}
              AND last_read_seq <> synced_read_seq
          `;
          const readMarkers = yield* Effect.forEach(markerRows, (row) =>
            currentTitle(row.threadId, row.title).pipe(
              Effect.map((title) => ({
                threadId: ThreadId.make(row.threadId),
                title,
                lastReadSeq: row.lastReadSeq,
              })),
            ),
          );
          mirrored.push({
            channelId,
            afterSeq: mirror.lastSeq,
            revision: mirror.syncRevision,
            ops,
            lastOpSeq: opRows.at(-1)?.opSeq ?? 0,
            readMarkers,
          });
        }
        for (const refusal of refused) {
          mirrored.push({
            channelId: refusal.channelId,
            afterSeq: 0,
            revision: 0,
            ops: [],
            lastOpSeq: 0,
            readMarkers: [],
            refused: refusal.reason,
          });
        }
        const files: ChannelSyncFiles | undefined =
          served === undefined ? undefined : { wants: yield* wantedFiles(sql, peer), ...served };
        const content =
          owned.length > 0 ||
          mirrored.some(
            (entry) =>
              entry.ops.length > 0 || entry.readMarkers.length > 0 || entry.refused !== undefined,
          ) ||
          (files !== undefined && carriesFiles(files));
        return {
          result: {
            envelope: {
              from: localEnvironmentId,
              owned,
              mirrored,
              ...(files === undefined ? {} : { files }),
            },
            content,
          },
          changes,
        };
      }),
    );
  });

  /**
   * As mirror: makes one message's reactions the owner's, with `pending` (this mirror's
   * unacknowledged changes) laid on top. Rows that stay keep their ids, so the delivery cursor
   * never sees them twice. Says whether anything changed.
   */
  const syncReactionsInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messageId: ChannelMessageId,
    owners: NonNullable<ChannelSyncOwned["messages"][number]["reactions"]>,
    pending: ReadonlyArray<Extract<ChannelSyncOp, { readonly kind: "react" }>>,
  ) {
    const wanted = new Map<
      string,
      { readonly kind: string; readonly reactor: ChannelParticipant; readonly at: string }
    >();
    const keyOf = (kind: string, reactor: ChannelParticipant) =>
      `${kind}\u0000${reactorKey(reactor)}`;
    for (const group of owners) {
      for (const { reactor, at } of group.by) {
        wanted.set(keyOf(group.kind, reactor), { kind: group.kind, reactor, at });
      }
    }
    for (const op of pending) {
      if (op.messageId !== messageId || !isReactionKind(op.reaction)) continue;
      const key = keyOf(op.reaction, op.by);
      if (op.remove === true) wanted.delete(key);
      else if (!wanted.has(key)) wanted.set(key, { kind: op.reaction, reactor: op.by, at: op.at });
    }
    const held = (yield* reactionRowsByMessage(sql, channelId, [messageId])).get(messageId) ?? [];
    let moved = false;
    for (const row of held) {
      if (wanted.delete(keyOf(row.kind, reactorOf(row)))) continue;
      yield* sql`DELETE FROM channel_reactions WHERE reaction_id = ${row.reactionId}`;
      moved = true;
    }
    for (const { kind, reactor, at } of wanted.values()) {
      yield* sql`
        INSERT INTO channel_reactions (channel_id, message_id, reactor_key, reactor_kind,
          reactor_environment_id, reactor_thread_id, kind, created_at)
        VALUES (${channelId}, ${messageId}, ${reactorKey(reactor)}, ${reactor.kind},
          ${reactor.kind === "agent" ? reactor.environmentId : null},
          ${reactor.kind === "agent" ? reactor.threadId : null}, ${kind}, ${at})
        ON CONFLICT DO NOTHING
      `;
      moved = true;
    }
    return moved;
  });

  /**
   * As mirror: makes the channel's pins the owner's, with `pending` (this mirror's unacknowledged
   * pins and unpins) laid on top. An owner too old for pins sends none and keeps none.
   */
  const syncPinsInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    owners: NonNullable<NonNullable<ChannelSyncOwned["state"]>["pins"]>,
    pending: ReadonlyArray<Extract<ChannelSyncOp, { readonly kind: "pin" }>>,
  ) {
    const wanted = new Map<string, { readonly by: ChannelParticipant; readonly at: string }>();
    for (const pin of owners) wanted.set(pin.messageId, { by: pin.by, at: pin.at });
    for (const op of pending) {
      if (op.remove === true) wanted.delete(op.messageId);
      else if (!wanted.has(op.messageId)) wanted.set(op.messageId, { by: op.by, at: op.at });
    }
    const held = yield* sql<{ readonly messageId: string; readonly pinnedAt: string }>`
      SELECT message_id AS "messageId", pinned_at AS "pinnedAt" FROM channel_pins
      WHERE channel_id = ${channelId}
    `;
    for (const row of held) {
      const want = wanted.get(row.messageId);
      if (want?.at === row.pinnedAt) {
        wanted.delete(row.messageId);
        continue;
      }
      if (want === undefined) {
        yield* sql`
          DELETE FROM channel_pins WHERE channel_id = ${channelId} AND message_id = ${row.messageId}
        `;
      }
    }
    for (const [messageId, { by, at }] of wanted) {
      yield* sql`
        INSERT INTO channel_pins (channel_id, message_id, pinned_by_json, pinned_at)
        VALUES (${channelId}, ${messageId}, ${yield* encodeParticipant(by)}, ${at})
        ON CONFLICT DO UPDATE SET pinned_by_json = excluded.pinned_by_json,
          pinned_at = excluded.pinned_at
      `;
    }
  });

  /** Files of a message that just arrived without them: this side will ask for them. */
  const expectFilesInTx = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    messageId: ChannelMessageId,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    const since = yield* now;
    for (const attachment of attachments) {
      yield* sql`
        INSERT INTO channel_file_transfers (attachment_id, channel_id, message_id, since)
        VALUES (${attachment.id}, ${channelId}, ${messageId}, ${since})
        ON CONFLICT DO NOTHING
      `;
    }
  });

  /** As mirror: applies the owner's delta for one channel. */
  const applyOwned = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    peer: ChannelPeer,
    delta: ChannelSyncOwned,
    changes: Array<ChannelChange>,
    refused: Array<ChannelSyncRefusal>,
  ) {
    const { channelId } = delta;
    const [existing] = yield* sql<{
      readonly ownerEnvironmentId: string;
      readonly deliveryHeld: number;
    }>`
      SELECT owner_environment_id AS "ownerEnvironmentId", delivery_held AS "deliveryHeld"
      FROM channels WHERE channel_id = ${channelId}
    `;
    if (existing !== undefined && existing.ownerEnvironmentId !== peer.environmentId) {
      if (delta.removed === undefined) {
        refused.push({ channelId, reason: "Another environment owns this channel here." });
      }
      return;
    }
    if (delta.removed !== undefined) {
      if (existing !== undefined)
        changes.push(...(yield* dropInTx(sql, channelId, peer.environmentId)));
      return;
    }
    const state = delta.state;
    if (state === undefined) return;
    if (!levelWithin(state.permissionLevel, peer.access)) {
      refused.push({ channelId, reason: aboveLink(state.permissionLevel, peer.access) });
      if (existing !== undefined)
        changes.push(...(yield* dropInTx(sql, channelId, peer.environmentId)));
      return;
    }
    const pinsBefore = pinsKey(yield* readPins(sql, channelId));
    const acknowledged = yield* sql<{ readonly opJson: string }>`
      DELETE FROM channel_outbox WHERE channel_id = ${channelId} AND op_seq <= ${delta.opsThrough}
      RETURNING op_json AS "opJson"
    `;
    let pendingPostsChanged = false;
    for (const row of acknowledged) {
      const op = yield* decodeOp(row.opJson);
      if (op.kind === "post" && op.author.kind === "user") pendingPostsChanged = true;
    }
    const archivedAt = state.archived ? yield* now : null;
    yield* sql`
      INSERT INTO channels (channel_id, owner_environment_id, name, description, permission_level,
        created_at, archived_at, latest_message_at, delivery_held)
      VALUES (${channelId}, ${peer.environmentId}, ${state.name}, ${state.description},
        ${state.permissionLevel}, ${state.createdAt}, ${archivedAt}, ${state.latestMessageAt},
        ${state.deliveryHeld ? 1 : 0})
      ON CONFLICT (channel_id) DO UPDATE SET name = excluded.name,
        description = excluded.description, permission_level = excluded.permission_level,
        archived_at = CASE WHEN excluded.archived_at IS NULL THEN NULL
          ELSE COALESCE(channels.archived_at, excluded.archived_at) END,
        latest_message_at = excluded.latest_message_at, delivery_held = excluded.delivery_held
    `;
    if (existing !== undefined && (existing.deliveryHeld === 1) !== state.deliveryHeld) {
      changes.push({
        _tag: "event",
        channelId,
        event: { type: "hold.changed", deliveryHeld: state.deliveryHeld },
      });
    }
    // Members: the owner's list, with this mirror's own unconfirmed joins and leaves on top.
    const pendingOps = yield* sql<{ readonly opJson: string }>`
      SELECT op_json AS "opJson" FROM channel_outbox WHERE channel_id = ${channelId}
    `;
    const joining = new Set<string>();
    const leaving = new Set<string>();
    const reacting: Array<Extract<ChannelSyncOp, { readonly kind: "react" }>> = [];
    const pinning: Array<Extract<ChannelSyncOp, { readonly kind: "pin" }>> = [];
    for (const row of pendingOps) {
      const op = yield* decodeOp(row.opJson);
      if (op.kind === "join") joining.add(memberKey(op.member));
      if (op.kind === "remove") leaving.add(memberKey(op.member));
      if (op.kind === "react") reacting.push(op);
      if (op.kind === "pin") pinning.push(op);
    }
    const before = new Map(
      (yield* sql<MemberRow>`
        SELECT environment_id AS "environmentId", thread_id AS "threadId", title,
          last_read_seq AS "lastReadSeq"
        FROM channel_members WHERE channel_id = ${channelId}
      `).map((row) => [memberKey(row), row]),
    );
    const listed = new Set<string>();
    for (const member of state.members) {
      const key = memberKey(member);
      listed.add(key);
      if (leaving.has(key)) continue;
      const previous = before.get(key);
      if (member.environmentId === localEnvironmentId) {
        if (previous !== undefined) {
          yield* sql`
            UPDATE channel_members SET synced_read_seq = ${member.lastReadSeq},
              last_read_seq = MAX(last_read_seq, ${member.lastReadSeq})
            WHERE channel_id = ${channelId} AND environment_id = ${member.environmentId}
              AND thread_id = ${member.threadId}
          `;
          continue;
        }
        // Invited from the owner's side: only this environment knows the thread's modes.
        const thread = yield* threads
          .getThreadShell(member.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const reason =
          thread === null || thread.deletedAt !== null
            ? "The thread does not exist there."
            : thread.runtimeMode !== state.permissionLevel
              ? `Thread ${member.threadId} runs in ${thread.runtimeMode} mode and this channel is for ${state.permissionLevel} threads.`
              : fenceRefusal(thread, peer);
        if (reason !== undefined || thread === null) {
          yield* enqueue(sql, channelId, {
            opSeq: 0,
            kind: "remove",
            member: memberRef(member),
            by: { kind: "agent", ...memberRef(member) },
            reason: reason ?? "The thread does not exist there.",
          });
          changes.push({ _tag: "sync" });
          continue;
        }
        yield* insertMemberInTx(sql, channelId, memberRef(member), {
          title: thread.title,
          lastReadSeq: member.lastReadSeq,
          joinedAt: member.joinedAt,
          invitedBy: member.invitedBy,
          syncedReadSeq: -1,
        });
        changes.push({
          _tag: "event",
          channelId,
          event: {
            type: "member.changed",
            member: { ...memberRef(member), title: thread.title, lastReadSeq: member.lastReadSeq },
          },
        });
        continue;
      }
      yield* sql`
        INSERT INTO channel_members (channel_id, environment_id, thread_id, title, last_read_seq,
          joined_at)
        VALUES (${channelId}, ${member.environmentId}, ${member.threadId}, ${member.title},
          ${member.lastReadSeq}, ${member.joinedAt})
        ON CONFLICT DO UPDATE SET title = excluded.title, last_read_seq = excluded.last_read_seq
      `;
      if (previous === undefined) yield* forgetFormerInTx(sql, channelId, memberRef(member));
      if (previous === undefined || previous.title !== member.title) {
        changes.push({
          _tag: "event",
          channelId,
          event: {
            type: "member.changed",
            member: { ...memberRef(member), title: member.title, lastReadSeq: member.lastReadSeq },
          },
        });
      } else if (previous.lastReadSeq !== member.lastReadSeq) {
        changes.push({
          _tag: "event",
          channelId,
          event: {
            type: "readMarker.moved",
            reader: { kind: "agent", ...memberRef(member) },
            lastReadSeq: member.lastReadSeq,
          },
        });
      }
    }
    for (const [key, previous] of before) {
      if (listed.has(key) || joining.has(key)) continue;
      changes.push(...(yield* removeMemberInTx(sql, channelId, memberRef(previous))));
    }
    // Former members: the owner's, under the titles it knows; a reaction cursor here stays.
    if (state.formerMembers !== undefined) {
      const held = new Map(
        (yield* readFormerMembers(sql, channelId)).map((former) => [memberKey(former), former]),
      );
      for (const former of state.formerMembers) {
        const key = memberKey(former);
        const previous = held.get(key);
        held.delete(key);
        if (joining.has(key) || (yield* isMember(sql, channelId, former))) continue;
        if (previous?.title === former.title && previous.leftAt === former.leftAt) continue;
        yield* sql`
          INSERT INTO channel_former_members (channel_id, environment_id, thread_id, title,
            left_at, reactions_delivered_id)
          VALUES (${channelId}, ${former.environmentId}, ${former.threadId}, ${former.title},
            ${former.leftAt}, (SELECT COALESCE(MAX(reaction_id), 0) FROM channel_reactions))
          ON CONFLICT DO UPDATE SET title = excluded.title, left_at = excluded.left_at
        `;
        changes.push({
          _tag: "event",
          channelId,
          event: { type: "member.removed", member: memberRef(former), former },
        });
      }
      for (const [key, stale] of held) {
        if (!leaving.has(key)) yield* forgetFormerInTx(sql, channelId, stale);
      }
    }
    // Messages keep the owner's seqs, so every environment shows one order.
    for (const message of delta.messages) {
      const [held] = yield* sql<{ readonly amendedAt: string | null }>`
        SELECT amended_at AS "amendedAt" FROM channel_messages
        WHERE channel_id = ${channelId} AND seq = ${message.seq}
      `;
      const { reactions: syncedReactions, attachmentsOn, ...synced } = message;
      // Its own posts come back from the owner with their files here.
      const elsewhere =
        synced.attachments === undefined || attachmentsOn === localEnvironmentId
          ? undefined
          : (attachmentsOn ?? peer.environmentId);
      const fields: ChannelMessage = {
        ...synced,
        ...(elsewhere === undefined ? {} : { attachmentsElsewhere: elsewhere }),
      };
      const tags = message.tags;
      const tagsJson = yield* encodeTags(tags);
      const author = message.author;
      yield* sql`
        INSERT INTO channel_messages (channel_id, seq, message_id, author_kind,
          author_environment_id, author_thread_id, text, tags_json, tags_user, created_at,
          amended_text, amended_at, attachments_json, attachments_on, reply_to, reply_to_seq, via)
        VALUES (${channelId}, ${message.seq}, ${message.id}, ${author.kind},
          ${author.kind === "agent" ? author.environmentId : null},
          ${author.kind === "agent" ? author.threadId : null}, ${message.text}, ${tagsJson},
          ${tags.some((tag) => tag.kind === "user") ? 1 : 0}, ${message.createdAt},
          ${message.amendment?.text ?? null}, ${message.amendment?.amendedAt ?? null},
          ${synced.attachments === undefined ? null : yield* encodeAttachments(synced.attachments)},
          ${elsewhere ?? null}, ${message.replyTo?.id ?? null}, ${message.replyTo?.seq ?? null},
          ${message.via ?? null})
        ON CONFLICT (channel_id, seq) DO UPDATE SET tags_json = excluded.tags_json,
          tags_user = excluded.tags_user, amended_text = excluded.amended_text,
          amended_at = excluded.amended_at,
          attachments_on = CASE WHEN channel_messages.attachments_on IS NULL THEN NULL
            ELSE excluded.attachments_on END
      `;
      if (held === undefined && elsewhere !== undefined) {
        yield* expectFilesInTx(sql, channelId, message.id, synced.attachments ?? []);
      }
      // Reactions: the owner's, with this mirror's own unconfirmed ones on top.
      const reactionsMoved =
        syncedReactions !== undefined &&
        (yield* syncReactionsInTx(sql, channelId, message.id, syncedReactions, reacting));
      const rows = (yield* reactionRowsByMessage(sql, channelId, [message.id])).get(message.id);
      const current: ChannelMessage =
        rows === undefined
          ? fields
          : {
              ...fields,
              reactions: toReactions(rows, (yield* reactionDelivery(sql, channelId))(author)),
            };
      if (held === undefined) {
        const root =
          message.replyTo === undefined
            ? undefined
            : yield* readMessage(sql, channelId, message.replyTo.id).pipe(
                Effect.catchTags({ ChannelError: () => Effect.undefined }),
              );
        changes.push({
          _tag: "event",
          channelId,
          event: {
            type: "message.posted",
            message: current,
            ...(root === undefined ? {} : { root }),
          },
        });
        continue;
      }
      if (held.amendedAt !== (message.amendment?.amendedAt ?? null)) {
        changes.push({
          _tag: "event",
          channelId,
          event: { type: "message.amended", message: current },
        });
      }
      if (reactionsMoved) {
        changes.push({
          _tag: "event",
          channelId,
          event: {
            type: "reactions.changed",
            messageId: message.id,
            seq: message.seq,
            reactions: current.reactions ?? [],
          },
        });
      }
    }
    // A fresh copy holds reactions its members' threads were never told of: they start as read.
    if (existing === undefined) {
      yield* sql`
        UPDATE channel_members
        SET reactions_delivered_id = (SELECT COALESCE(MAX(reaction_id), 0) FROM channel_reactions)
        WHERE channel_id = ${channelId}
      `;
    }
    if (pendingPostsChanged) {
      changes.push({
        _tag: "event",
        channelId,
        event: {
          type: "pendingPosts.changed",
          pendingPosts: yield* readPendingPosts(sql, channelId),
        },
      });
    }
    yield* syncPinsInTx(sql, channelId, state.pins ?? [], pinning);
    if (pinsKey(yield* readPins(sql, channelId)) !== pinsBefore) {
      changes.push(yield* pinsChanged(sql, channelId));
    }
    yield* sql`
      UPDATE channels SET
        last_seq = (SELECT COALESCE(MAX(seq), 0) FROM channel_messages
          WHERE channel_id = ${channelId}),
        sync_revision = COALESCE(${delta.revision ?? null}, sync_revision)
      WHERE channel_id = ${channelId}
    `;
    changes.push({ _tag: "shell", channelId });
  });

  /** As owner: one change a mirror on `peer` sent. Refused changes are logged and dropped. */
  const applyOp = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    peer: ChannelPeer,
    channelId: ChannelId,
    op: ChannelSyncOp,
    changes: Array<ChannelChange>,
  ) {
    // A peer speaks for the user and for its own threads, never for another environment's.
    const speaksFor = (participant: ChannelParticipant) =>
      participant.kind === "user" || participant.environmentId === peer.environmentId
        ? Effect.void
        : Effect.fail(fail("An environment may act only as its own threads.", { channelId }));
    switch (op.kind) {
      case "create": {
        const [exists] = yield* sql`SELECT 1 FROM channels WHERE channel_id = ${channelId}`;
        if (exists !== undefined) return;
        yield* speaksFor(op.by);
        if (!levelWithin(op.permissionLevel, peer.access)) {
          return yield* fail(aboveLink(op.permissionLevel, peer.access), { channelId });
        }
        yield* sql`
          INSERT INTO channels (channel_id, owner_environment_id, name, description,
            permission_level, created_at, revision)
          VALUES (${channelId}, ${localEnvironmentId}, ${op.name}, ${op.description},
            ${op.permissionLevel}, ${op.createdAt}, 1)
        `;
        if (op.by.kind === "agent") {
          yield* insertMemberInTx(sql, channelId, op.by, {
            title: op.title ?? op.by.threadId,
            lastReadSeq: 0,
            joinedAt: op.createdAt,
            invitedBy: null,
            syncedReadSeq: 0,
          });
        }
        // Shared with its creator's environment even while no thread there is a member.
        yield* sql`
          UPDATE channel_peer_cursors SET keep = 1
          WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
        `;
        changes.push({ _tag: "shell", channelId });
        return;
      }
      case "post": {
        const [exists] = yield* sql`
          SELECT 1 FROM channel_messages WHERE message_id = ${op.messageId}
        `;
        if (exists !== undefined) return;
        yield* speaksFor(op.author);
        yield* requireActorMember(sql, channelId, op.author);
        // The mirror checked the reply against what it held; a root withdrawn here since, or not
        // known here, must not lose the message, so it is posted in the channel instead.
        const thread =
          op.replyTo === undefined
            ? undefined
            : yield* threadRootInTx(sql, channelId, op.replyTo).pipe(
                Effect.catchTags({
                  ChannelError: (error) =>
                    Effect.logWarning(
                      "Posted a reply from a linked environment as a plain message",
                      {
                        channelId,
                        reason: error.message,
                      },
                    ).pipe(Effect.as(undefined)),
                }),
              );
        const posted = yield* postInTx(
          sql,
          channelId,
          op.author,
          op.text,
          op.messageId,
          op.createdAt,
          { attachments: op.attachments ?? [], on: peer.environmentId },
          thread,
          op.via,
        );
        yield* expectFilesInTx(sql, channelId, op.messageId, op.attachments ?? []);
        changes.push(...posted.changes);
        return;
      }
      case "amend": {
        yield* speaksFor(op.author);
        const amended = yield* amendInTx(
          sql,
          channelId,
          op.author,
          op.messageId,
          op.text,
          op.amendedAt,
        );
        changes.push(...amended.changes, { _tag: "shell", channelId });
        return;
      }
      case "join": {
        if (op.member.environmentId !== peer.environmentId) {
          return yield* fail("An environment may add only its own threads.", { channelId });
        }
        yield* speaksFor(op.by);
        yield* requireActorMember(sql, channelId, op.by);
        const row = yield* readChannelRow(sql, channelId);
        if (!levelWithin(row.permissionLevel, peer.access)) {
          return yield* fail(aboveLink(row.permissionLevel, peer.access), { channelId });
        }
        yield* assertLocalMembersAllow(sql, channelId, peer);
        const inserted = yield* insertMemberInTx(sql, channelId, op.member, {
          title: op.title,
          lastReadSeq: row.lastSeq,
          joinedAt: yield* now,
          invitedBy: op.by,
          syncedReadSeq: 0,
        });
        if (inserted) {
          yield* touch(sql, channelId);
          changes.push(
            {
              _tag: "event",
              channelId,
              event: {
                type: "member.changed",
                member: { ...op.member, title: op.title, lastReadSeq: row.lastSeq },
              },
            },
            { _tag: "shell", channelId },
          );
        }
        return;
      }
      case "remove": {
        yield* speaksFor(op.by);
        if (op.by.kind === "agent" && !sameMember(op.by, op.member)) {
          yield* requireActorMember(sql, channelId, op.by);
        }
        if (op.reason !== undefined) {
          yield* Effect.logInfo("A linked environment removed a channel member", {
            channelId,
            threadId: op.member.threadId,
            reason: op.reason,
          });
        }
        changes.push(...(yield* removeMemberInTx(sql, channelId, op.member)));
        return;
      }
      case "release":
        changes.push(...(yield* releaseInTx(sql, channelId)));
        return;
      case "react": {
        yield* speaksFor(op.by);
        yield* requireActorMember(sql, channelId, op.by);
        if (!isReactionKind(op.reaction)) {
          return yield* fail(`This environment does not know the reaction ${op.reaction}.`, {
            channelId,
          });
        }
        changes.push(
          ...(yield* reactInTx(sql, channelId, op.by, {
            messageId: op.messageId,
            kind: op.reaction,
            remove: op.remove === true,
            at: op.at,
            owned: true,
          })),
        );
        return;
      }
      case "pin": {
        yield* speaksFor(op.by);
        yield* requireActorMember(sql, channelId, op.by);
        changes.push(
          ...(yield* pinInTx(sql, channelId, op.by, {
            messageId: op.messageId,
            pinned: op.remove !== true,
            at: op.at,
          })),
        );
        return;
      }
    }
  });

  /** As owner: applies one mirror's report for one channel. */
  const applyMirrored = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    peer: ChannelPeer,
    report: ChannelSyncMirrored,
    changes: Array<ChannelChange>,
  ) {
    const { channelId } = report;
    const [owner] = yield* sql<{ readonly ownerEnvironmentId: string }>`
      SELECT owner_environment_id AS "ownerEnvironmentId" FROM channels
      WHERE channel_id = ${channelId}
    `;
    if (owner !== undefined && owner.ownerEnvironmentId !== localEnvironmentId) return;
    yield* sql`
      INSERT INTO channel_peer_cursors (channel_id, environment_id)
      VALUES (${channelId}, ${peer.environmentId})
      ON CONFLICT DO NOTHING
    `;
    const [cursor] = yield* sql<{ readonly opsThrough: number }>`
      SELECT ops_through AS "opsThrough" FROM channel_peer_cursors
      WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
    `;
    let opsThrough = cursor?.opsThrough ?? 0;
    if (report.refused !== undefined) {
      yield* Effect.logInfo("A linked environment refused a channel", {
        channelId,
        environmentId: peer.environmentId,
        reason: report.refused,
      });
      for (const member of yield* readMembers(sql, channelId)) {
        if (member.environmentId !== peer.environmentId) continue;
        changes.push(...(yield* removeMemberInTx(sql, channelId, memberRef(member))));
      }
    }
    for (const op of report.ops.toSorted((a, b) => a.opSeq - b.opSeq)) {
      if (op.opSeq <= opsThrough) continue;
      // Only failures that are the op's own; a storage error aborts the exchange.
      yield* applyOp(sql, peer, channelId, op, changes).pipe(
        Effect.catchTags({
          ChannelError: (error) =>
            Effect.logWarning("Dropped a channel change from a linked environment", {
              channelId,
              environmentId: peer.environmentId,
              kind: op.kind,
              reason: error.message,
            }),
        }),
      );
      opsThrough = op.opSeq;
    }
    // Kinds this build does not know were skipped above; they are acknowledged all the same.
    opsThrough = Math.max(opsThrough, report.lastOpSeq);
    const [row] = yield* sql<{ readonly lastSeq: number }>`
      SELECT last_seq AS "lastSeq" FROM channels
      WHERE channel_id = ${channelId} AND owner_environment_id = ${localEnvironmentId}
    `;
    if (row !== undefined) {
      for (const marker of report.readMarkers) {
        const lastReadSeq = Math.min(marker.lastReadSeq, row.lastSeq);
        const reader = { environmentId: peer.environmentId, threadId: marker.threadId };
        const [held] = yield* sql<{ readonly title: string }>`
          SELECT title FROM channel_members
          WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
            AND thread_id = ${marker.threadId}
        `;
        const moved = yield* sql<{ readonly lastReadSeq: number }>`
          UPDATE channel_members SET title = ${marker.title},
            last_read_seq = MAX(last_read_seq, ${lastReadSeq})
          WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
            AND thread_id = ${marker.threadId}
            AND (last_read_seq < ${lastReadSeq} OR title <> ${marker.title})
          RETURNING last_read_seq AS "lastReadSeq"
        `;
        for (const updated of moved) {
          changes.push({
            _tag: "event",
            channelId,
            event:
              held !== undefined && held.title !== marker.title
                ? {
                    type: "member.changed",
                    member: { ...reader, title: marker.title, lastReadSeq: updated.lastReadSeq },
                  }
                : {
                    type: "readMarker.moved",
                    reader: { kind: "agent", ...reader },
                    lastReadSeq: updated.lastReadSeq,
                  },
          });
        }
      }
      // Whatever it sent is answered with the state it produced, which confirms its markers.
      if (report.ops.length > 0 || report.readMarkers.length > 0) yield* touch(sql, channelId);
    }
    yield* sql`
      UPDATE channel_peer_cursors SET after_seq = ${report.afterSeq}, revision = ${report.revision},
        ops_through = ${opsThrough},
        ops_pending = ${report.lastOpSeq}
      WHERE channel_id = ${channelId} AND environment_id = ${peer.environmentId}
    `;
  });

  const receive: ChannelService["Service"]["sync"]["receive"] = Effect.fn(
    "ChannelService.syncReceive",
  )(function* (peer, envelope) {
    if (envelope.from !== peer.environmentId) {
      return yield* fail(
        `The linked environment answered as ${envelope.from}, not ${peer.environmentId}.`,
      );
    }
    const seenAt = yield* now;
    const applied = yield* commit("Could not apply the channel sync.", undefined, (sql) =>
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO channel_peers (environment_id, direction, session_id, access, seen_at,
            takes_files)
          VALUES (${peer.environmentId}, ${peer.direction}, ${peer.sessionId ?? null},
            ${peer.access}, ${seenAt}, ${envelope.files === undefined ? 0 : 1})
          ON CONFLICT (environment_id) DO UPDATE SET direction = excluded.direction,
            session_id = excluded.session_id, access = excluded.access, seen_at = excluded.seen_at,
            takes_files = excluded.takes_files
        `;
        const changes: Array<ChannelChange> = [];
        const refused: Array<ChannelSyncRefusal> = [];
        for (const delta of envelope.owned) {
          yield* applyOwned(sql, peer, delta, changes, refused);
        }
        for (const report of envelope.mirrored) {
          yield* applyMirrored(sql, peer, report, changes);
        }
        // A channel it no longer mirrors (it lost or forgot its copy) starts over.
        const reported = new Set<string>(envelope.mirrored.map((report) => report.channelId));
        const cursors = yield* sql<{ readonly channelId: string }>`
          SELECT channel_id AS "channelId" FROM channel_peer_cursors
          WHERE environment_id = ${peer.environmentId} AND revision >= 0
        `;
        for (const cursor of cursors) {
          if (reported.has(cursor.channelId)) continue;
          yield* sql`
            UPDATE channel_peer_cursors SET after_seq = 0, revision = -1
            WHERE channel_id = ${cursor.channelId} AND environment_id = ${peer.environmentId}
          `;
        }
        const content =
          envelope.owned.length > 0 ||
          envelope.mirrored.some(
            (entry) =>
              entry.ops.length > 0 || entry.readMarkers.length > 0 || entry.refused !== undefined,
          );
        return { result: { refused, content }, changes };
      }),
    );
    // After the messages, so a piece of a file posted in this same envelope finds its message.
    const files = envelope.files;
    if (files !== undefined) {
      yield* recordMissingFiles(peer, files.missing);
      for (const chunk of files.chunks) yield* acceptChunk(peer, chunk);
    }
    return {
      carry: { refused: applied.refused, wants: files?.wants },
      content: applied.content || (files !== undefined && carriesFiles(files)),
    };
  });

  const nextChange: ChannelService["Service"]["sync"]["nextChange"] = PubSub.subscribe(
    changes,
  ).pipe(Effect.map((subscription) => PubSub.take(subscription).pipe(Effect.asVoid)));

  return ChannelService.of({
    deliveryTriggers,
    userMentions,
    memberRefs,
    pendingDelivery,
    recordDelivery,
    refreshMemberTitle,
    removeThreadMemberships,
    list,
    memberChannels,
    memberRead,
    subscribeChannels,
    subscribeChannel,
    history,
    create,
    post,
    memberPost,
    amend,
    react,
    pinMessage,
    update,
    setArchived,
    inviteMember,
    removeMember,
    setMuted,
    setPinned,
    delete: remove,
    markRead,
    markUnread,
    advanceReadMarker,
    releaseHold,
    copyAttachmentsForThread,
    sync: { prepare, receive, nextChange },
  });
});

/** Keeps `channels.sqlite` beside the main state database. */
export const layer = Layer.effect(
  ChannelService,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWithFilename(
      path.join(path.dirname(dbPath), "channels.sqlite"),
      Option.some(yield* Effect.context<AttachmentStorage>()),
    );
  }),
);

/** Takes attachments only where the test provides their storage. */
export const layerMemory = Layer.effect(
  ChannelService,
  Effect.gen(function* () {
    const storage = Option.all({
      config: yield* Effect.serviceOption(ServerConfig.ServerConfig),
      fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
      documents: yield* Effect.serviceOption(DocumentText.DocumentText),
    }).pipe(
      Option.map(({ config, fileSystem, documents }) =>
        Context.make(ServerConfig.ServerConfig, config).pipe(
          Context.add(FileSystem.FileSystem, fileSystem),
          Context.add(DocumentText.DocumentText, documents),
        ),
      ),
    );
    return yield* makeWithFilename(":memory:", storage);
  }),
);
