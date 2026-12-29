import * as Schema from "effect/Schema";

import {
  ChannelId,
  ChannelMessageId,
  EnvironmentId,
  ForwardCompatibleArray,
  ForwardCompatibleUnion,
  ForwardCompatibleUnionArray,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ChatAttachment,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import { RuntimeMode } from "./providerPolicy.ts";

// Ids stay environment-qualified so members and owners on linked environments need no rewrite.

export const ChannelRef = Schema.Struct({
  ownerEnvironmentId: EnvironmentId,
  channelId: ChannelId,
});
export type ChannelRef = typeof ChannelRef.Type;

/** An agent member: one thread on one environment. */
export const ChannelMemberRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ChannelMemberRef = typeof ChannelMemberRef.Type;

const ChannelUserParticipant = Schema.Struct({ kind: Schema.Literal("user") });
const ChannelAgentParticipant = Schema.Struct({
  kind: Schema.Literal("agent"),
  ...ChannelMemberRef.fields,
});
const channelParticipantMembers = [ChannelUserParticipant, ChannelAgentParticipant] as const;

/** Who writes or is tagged: the user, who is in every channel, or an agent member. */
export const ChannelParticipant = Schema.Union(channelParticipantMembers);
export type ChannelParticipant = typeof ChannelParticipant.Type;

/** Orders a channel's messages; 0 means before the first message. */
export const ChannelMessageSeq = NonNegativeInt;

const ChannelName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const ChannelDescription = Schema.String.check(Schema.isMaxLength(500));
const ChannelMessageText = Schema.String.check(Schema.isMaxLength(100_000));
const ChannelAttachments = Schema.Array(ChatAttachment).check(
  Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
);

export const ChannelShell = Schema.Struct({
  ...ChannelRef.fields,
  name: Schema.String,
  description: Schema.String,
  /** Members must run in exactly this mode. */
  permissionLevel: RuntimeMode,
  /** Agent members; the user is in every channel and not counted. */
  memberCount: NonNegativeInt,
  muted: Schema.Boolean,
  pinned: Schema.Boolean,
  archived: Schema.Boolean,
  /** Messages from others after the user's read marker. */
  unreadCount: NonNegativeInt,
  /** Of those, the ones that tag the user. */
  unreadTagCount: NonNegativeInt,
  latestMessageAt: Schema.NullOr(IsoDateTime),
  /** Too many agent messages in a row without the user: agents are not woken until released. */
  deliveryHeld: Schema.Boolean,
  createdAt: IsoDateTime,
});
export type ChannelShell = typeof ChannelShell.Type;

export const ChannelMember = Schema.Struct({
  ...ChannelMemberRef.fields,
  title: Schema.String,
  /** The last message that entered the member's context. */
  lastReadSeq: ChannelMessageSeq,
});
export type ChannelMember = typeof ChannelMember.Type;

/** A thread that was a member and left or was removed, with the title it had then. */
export const ChannelFormerMember = Schema.Struct({
  ...ChannelMemberRef.fields,
  title: Schema.String,
  leftAt: IsoDateTime,
});
export type ChannelFormerMember = typeof ChannelFormerMember.Type;

/**
 * A reaction on a message. Clients map the keys to symbols; a key this build does not know is
 * dropped where reactions arrive in lists, so a later kind does not break an older client.
 */
export const ChannelReactionKind = Schema.Literals([
  "thumbs_up",
  "check",
  "thumbs_down",
  "shrug",
  "question",
]);
export type ChannelReactionKind = typeof ChannelReactionKind.Type;

/** Whether the reaction reached the message's author; absent where this environment cannot tell. */
const reactionDelivered = { delivered: Schema.optionalKey(Schema.Boolean) };
const channelReactorMembers = [
  Schema.Struct({ ...ChannelUserParticipant.fields, ...reactionDelivered }),
  Schema.Struct({ ...ChannelAgentParticipant.fields, ...reactionDelivered }),
] as const;

/** One kind of reaction on a message and who reacted with it, oldest first. */
export const ChannelReaction = Schema.Struct({
  kind: ChannelReactionKind,
  by: ForwardCompatibleUnionArray(channelReactorMembers, "kind"),
});
export type ChannelReaction = typeof ChannelReaction.Type;

const ChannelReactions = ForwardCompatibleArray(ChannelReaction);

/**
 * The thread a reply belongs to: its root, a message that is not itself a reply. One level only,
 * so a reply to a reply names the same root.
 */
export const ChannelReplyTo = Schema.Struct({ id: ChannelMessageId, seq: ChannelMessageSeq });
export type ChannelReplyTo = typeof ChannelReplyTo.Type;

const ChannelVia = Schema.String.check(Schema.isMaxLength(100));

const ChannelMessageAmendment = Schema.Struct({
  /** Empty withdraws the message. */
  text: Schema.String,
  amendedAt: IsoDateTime,
});

export const ChannelMessage = Schema.Struct({
  id: ChannelMessageId,
  seq: ChannelMessageSeq,
  author: ForwardCompatibleUnion(channelParticipantMembers, "kind"),
  /** The original text, kept when the message is amended. */
  text: Schema.String,
  /** Who the mentions in the text tag (in the amendment's text once amended); `<@channel>` expanded. */
  tags: ForwardCompatibleUnionArray(channelParticipantMembers, "kind"),
  createdAt: IsoDateTime,
  amendment: Schema.optionalKey(ChannelMessageAmendment),
  /** One entry per kind with at least one reactor; absent when there are none. */
  reactions: Schema.optionalKey(ChannelReactions),
  /** Files posted with the message, stored like a thread's attachments; absent when none. */
  attachments: Schema.optionalKey(ChannelAttachments),
  /**
   * The linked environment that holds the attachments' bytes, while the environment serving this
   * message does not (yet): they are shown and delivered only once they arrived.
   */
  attachmentsElsewhere: Schema.optionalKey(EnvironmentId),
  /** Set on a reply: the root of its thread. A build without replies shows it as a plain message. */
  replyTo: Schema.optionalKey(ChannelReplyTo),
  /**
   * A user message an outside app (an MCP client) posted for the user: the app's name. A build
   * without it shows the message as the user's own.
   */
  via: Schema.optionalKey(ChannelVia),
});
export type ChannelMessage = typeof ChannelMessage.Type;

/**
 * Whether `is` names a watcher of a thread, given as its root then its replies: an author of one
 * of them, or anyone one of them tags. Watching is derived from the messages, so it follows their
 * amendments; a withdrawn message tags no one.
 */
export function channelThreadWatched(
  thread: ReadonlyArray<Pick<ChannelMessage, "author" | "tags">>,
  is: (participant: ChannelMessage["author"]) => boolean,
): boolean {
  return thread.some((message) => is(message.author) || message.tags.some(is));
}

/**
 * A message pinned to its channel, so what still needs resolving does not scroll away. Pins belong
 * to the channel: any member or the user pins and unpins any message, and withdrawing drops it.
 */
export const ChannelPin = Schema.Struct({
  message: ChannelMessage,
  pinnedBy: ForwardCompatibleUnion(channelParticipantMembers, "kind"),
  pinnedAt: IsoDateTime,
});
export type ChannelPin = typeof ChannelPin.Type;

/** Newest pin first. */
const ChannelPins = ForwardCompatibleArray(ChannelPin);

export const ChannelMessagesPage = Schema.Struct({
  /** Oldest first. */
  messages: ForwardCompatibleArray(ChannelMessage),
  /** Pass as `before` to `channels.history` for older messages; null when there are none. */
  before: Schema.NullOr(ChannelMessageSeq),
  /** The roots of replies in `messages` that are not in it themselves; absent when none. */
  roots: Schema.optionalKey(ForwardCompatibleArray(ChannelMessage)),
});
export type ChannelMessagesPage = typeof ChannelMessagesPage.Type;

const ChannelsSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  channels: ForwardCompatibleArray(ChannelShell),
});
const ChannelsChanged = Schema.Struct({ type: Schema.Literal("changed"), channel: ChannelShell });
const ChannelsRemoved = Schema.Struct({ type: Schema.Literal("removed"), channel: ChannelRef });

/** A frame of `channels.subscribe`: the list once, then one channel at a time. */
export const ChannelsStreamEvent = ForwardCompatibleUnion(
  [ChannelsSnapshot, ChannelsChanged, ChannelsRemoved],
  "type",
);
export type ChannelsStreamEvent = typeof ChannelsStreamEvent.Type;

const ChannelSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  ...ChannelMessagesPage.fields,
  members: ForwardCompatibleArray(ChannelMember),
  /** Threads that left; their messages keep their names. Absent from an older server. */
  formerMembers: Schema.optionalKey(ForwardCompatibleArray(ChannelFormerMember)),
  userLastReadSeq: ChannelMessageSeq,
  /** The user's posts this mirror has queued for the owner, oldest first; seq 0 until accepted. */
  pendingPosts: Schema.optionalKey(ForwardCompatibleArray(ChannelMessage)),
  /** The channel's pinned messages, newest pin first; absent when none or from an older server. */
  pins: Schema.optionalKey(ChannelPins),
});
const ChannelMessagePosted = Schema.Struct({
  type: Schema.Literal("message.posted"),
  message: ChannelMessage,
  /** With a reply: its root as it is now, which a client may not hold. */
  root: Schema.optionalKey(ChannelMessage),
});
const ChannelMessageAmended = Schema.Struct({
  type: Schema.Literal("message.amended"),
  message: ChannelMessage,
});
const ChannelMemberChanged = Schema.Struct({
  type: Schema.Literal("member.changed"),
  member: ChannelMember,
});
const ChannelMemberRemoved = Schema.Struct({
  type: Schema.Literal("member.removed"),
  member: ChannelMemberRef,
  /** The thread as a former member; also sent alone when a former member's title changes. */
  former: Schema.optionalKey(ChannelFormerMember),
});
const ChannelReadMarkerMoved = Schema.Struct({
  type: Schema.Literal("readMarker.moved"),
  reader: ForwardCompatibleUnion(channelParticipantMembers, "kind"),
  lastReadSeq: ChannelMessageSeq,
});
/** A message's reactions as they are now; `seq` places it, 0 for one not seen yet. */
const ChannelReactionsChanged = Schema.Struct({
  type: Schema.Literal("reactions.changed"),
  messageId: ChannelMessageId,
  seq: ChannelMessageSeq,
  reactions: ChannelReactions,
});
/** The user's queued posts on a mirror, all of them; an accepted one arrives as a post. */
const ChannelPendingPostsChanged = Schema.Struct({
  type: Schema.Literal("pendingPosts.changed"),
  pendingPosts: ForwardCompatibleArray(ChannelMessage),
});
/**
 * The pinned messages, all of them, after a pin or unpin. A pinned message's later amendments and
 * reactions arrive as `message.amended` and `reactions.changed` like any other message's.
 */
const ChannelPinsChanged = Schema.Struct({
  type: Schema.Literal("pins.changed"),
  pins: ChannelPins,
});
const ChannelHoldChanged = Schema.Struct({
  type: Schema.Literal("hold.changed"),
  deliveryHeld: Schema.Boolean,
});

const channelStreamEventMembers = [
  ChannelSnapshot,
  ChannelMessagePosted,
  ChannelMessageAmended,
  ChannelMemberChanged,
  ChannelMemberRemoved,
  ChannelReadMarkerMoved,
  ChannelHoldChanged,
  ChannelReactionsChanged,
  ChannelPendingPostsChanged,
  ChannelPinsChanged,
] as const;

/** A frame of `channels.subscribeChannel`; the stream ends when the channel is deleted. */
export const ChannelStreamEvent = ForwardCompatibleUnion(channelStreamEventMembers, "type");
export type ChannelStreamEvent = typeof ChannelStreamEvent.Type;

export const ChannelsSubscribeInput = Schema.Struct({});

export const ChannelInput = Schema.Struct({ channel: ChannelRef });
export type ChannelInput = typeof ChannelInput.Type;

export const ChannelHistoryInput = Schema.Struct({
  channel: ChannelRef,
  before: ChannelMessageSeq,
});
export type ChannelHistoryInput = typeof ChannelHistoryInput.Type;

export const ChannelCreateInput = Schema.Struct({
  ownerEnvironmentId: EnvironmentId,
  name: ChannelName,
  description: ChannelDescription,
  permissionLevel: RuntimeMode,
});
export type ChannelCreateInput = typeof ChannelCreateInput.Type;

/**
 * A mention written in a message's text: `<@user>`, `<@channel>` (every member), `<@here>`
 * (every member not settled) or `<@threadId>`. The server derives a message's `tags` from them. A new RegExp per call, since
 * a global pattern carries `lastIndex`.
 */
export const channelMentionPattern = () => /<@([^\s<>@]+)>/g;

/**
 * Mentions in `text` make the tags; there is no separate tag list. Attachments are uploads
 * (`attachments.createUploadUrl`), which the channel claims as it posts.
 */
export const ChannelPostInput = Schema.Struct({
  channel: ChannelRef,
  text: ChannelMessageText,
  attachments: Schema.optionalKey(ChannelAttachments),
  /** Pins the new message to the channel. */
  pin: Schema.optionalKey(Schema.Boolean),
  /** Posts a reply in the thread of this message (its root, when it is itself a reply). */
  replyTo: Schema.optionalKey(ChannelMessageId),
});
export type ChannelPostInput = typeof ChannelPostInput.Type;

export const ChannelPostResult = Schema.Struct({
  message: ChannelMessage,
  /** Agents are not woken by new messages until the user releases the channel. */
  deliveryHeld: Schema.Boolean,
  /**
   * Posted to a channel another environment owns: queued here until the owner accepts it and
   * gives it its seq (0 until then). `deliveryHeld` is what this environment last heard.
   */
  pending: Schema.optionalKey(Schema.Literal(true)),
});
export type ChannelPostResult = typeof ChannelPostResult.Type;

export const ChannelAmendInput = Schema.Struct({
  channel: ChannelRef,
  messageId: ChannelMessageId,
  text: ChannelMessageText,
});
export type ChannelAmendInput = typeof ChannelAmendInput.Type;

/** Adds or removes the caller's own reaction of `kind`; each reactor has one of each kind. */
export const ChannelReactInput = Schema.Struct({
  channel: ChannelRef,
  messageId: ChannelMessageId,
  kind: ChannelReactionKind,
  remove: Schema.optionalKey(Schema.Boolean),
});
export type ChannelReactInput = typeof ChannelReactInput.Type;

/** Pins a message to its channel or unpins it; pinning a pinned message changes nothing. */
export const ChannelPinMessageInput = Schema.Struct({
  channel: ChannelRef,
  messageId: ChannelMessageId,
  pinned: Schema.Boolean,
});
export type ChannelPinMessageInput = typeof ChannelPinMessageInput.Type;

export const ChannelUpdateInput = Schema.Struct({
  channel: ChannelRef,
  name: Schema.optionalKey(ChannelName),
  description: Schema.optionalKey(ChannelDescription),
});
export type ChannelUpdateInput = typeof ChannelUpdateInput.Type;

export const ChannelSetMutedInput = Schema.Struct({ channel: ChannelRef, muted: Schema.Boolean });
export type ChannelSetMutedInput = typeof ChannelSetMutedInput.Type;

export const ChannelSetPinnedInput = Schema.Struct({ channel: ChannelRef, pinned: Schema.Boolean });
export type ChannelSetPinnedInput = typeof ChannelSetPinnedInput.Type;

export const ChannelSetArchivedInput = Schema.Struct({
  channel: ChannelRef,
  archived: Schema.Boolean,
});
export type ChannelSetArchivedInput = typeof ChannelSetArchivedInput.Type;

/** Moves the user's read marker, back as well (mark unread). Absent `lastReadSeq`: everything. */
export const ChannelMarkReadInput = Schema.Struct({
  channel: ChannelRef,
  lastReadSeq: Schema.optionalKey(ChannelMessageSeq),
});
export type ChannelMarkReadInput = typeof ChannelMarkReadInput.Type;

export const ChannelMemberInput = Schema.Struct({ channel: ChannelRef, member: ChannelMemberRef });
export type ChannelMemberInput = typeof ChannelMemberInput.Type;

/**
 * `t3_channel_sync`: the link holder exchanges an owner's channel state for its mirrors' changes.
 * Participants are strict: both ends must know the same kinds. New kinds of change travel as new
 * optional fields (owner to mirror) or new op kinds (mirror to owner), which an older peer skips.
 */
const ChannelSyncMessage = Schema.Struct({
  id: ChannelMessageId,
  seq: ChannelMessageSeq,
  author: ChannelParticipant,
  text: Schema.String,
  tags: Schema.Array(ChannelParticipant),
  createdAt: IsoDateTime,
  amendment: Schema.optionalKey(ChannelMessageAmendment),
  /** The owner's reactions on it; an older owner sends none, a newer one's unknown kinds drop. */
  reactions: Schema.optionalKey(
    ForwardCompatibleArray(
      Schema.Struct({
        kind: ChannelReactionKind,
        by: Schema.Array(Schema.Struct({ reactor: ChannelParticipant, at: IsoDateTime })),
      }),
    ),
  ),
  attachments: Schema.optionalKey(ChannelAttachments),
  /** The environment that holds the attachments' bytes; the receiver pulls them from the sender. */
  attachmentsOn: Schema.optionalKey(EnvironmentId),
  /** A build without replies ignores it and keeps the message as a plain one. */
  replyTo: Schema.optionalKey(ChannelReplyTo),
  /** An older build ignores it and shows the message as the user's own. */
  via: Schema.optionalKey(ChannelVia),
});

const ChannelSyncMember = Schema.Struct({
  ...ChannelMemberRef.fields,
  title: Schema.String,
  lastReadSeq: ChannelMessageSeq,
  joinedAt: IsoDateTime,
  /** Set until the member's own environment delivered its invite notice. */
  invitedBy: Schema.NullOr(ChannelParticipant),
});

const ChannelSyncFormerMember = Schema.Struct({
  ...ChannelMemberRef.fields,
  title: Schema.String,
  leftAt: IsoDateTime,
});

/** Owner to mirror, for one channel shared with the receiving environment. */
export const ChannelSyncOwned = Schema.Struct({
  channelId: ChannelId,
  /** The mirror drops its copy: the channel is gone, or no longer shared with it. */
  removed: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      permissionLevel: RuntimeMode,
      createdAt: IsoDateTime,
      archived: Schema.Boolean,
      deliveryHeld: Schema.Boolean,
      latestMessageAt: Schema.NullOr(IsoDateTime),
      members: Schema.Array(ChannelSyncMember),
      /** The owner's former members, all of them; an older owner sends none. */
      formerMembers: Schema.optionalKey(Schema.Array(ChannelSyncFormerMember)),
      /**
       * The owner's pins, all of them, possibly on messages the mirror does not hold yet. An older
       * owner sends none and keeps no pins, so the mirror drops its own once they are acknowledged.
       */
      pins: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ messageId: ChannelMessageId, by: ChannelParticipant, at: IsoDateTime }),
        ),
      ),
    }),
  ),
  /** New messages after the mirror's `afterSeq`, then older ones amended since its revision. */
  messages: Schema.Array(ChannelSyncMessage),
  /** The revision the mirror holds once it applied this; absent while `more` remains. */
  revision: Schema.optionalKey(NonNegativeInt),
  /** The highest of the mirror's ops the owner has applied. */
  opsThrough: NonNegativeInt,
});
export type ChannelSyncOwned = typeof ChannelSyncOwned.Type;

const op = <const Kind extends string, Fields extends Schema.Struct.Fields>(
  kind: Kind,
  fields: Fields,
) => Schema.Struct({ opSeq: NonNegativeInt, kind: Schema.Literal(kind), ...fields });

const channelSyncOpMembers = [
  op("create", {
    name: ChannelName,
    description: ChannelDescription,
    permissionLevel: RuntimeMode,
    by: ChannelParticipant,
    /** The creating thread's title, when an agent creates it. */
    title: Schema.optionalKey(Schema.String),
    createdAt: IsoDateTime,
  }),
  op("post", {
    messageId: ChannelMessageId,
    author: ChannelParticipant,
    text: ChannelMessageText,
    createdAt: IsoDateTime,
    /** Stored on the sending mirror; the owner pulls the bytes from it. */
    attachments: Schema.optionalKey(ChannelAttachments),
    /** The thread's root; an owner without replies (or that cannot place it) posts it plain. */
    replyTo: Schema.optionalKey(ChannelMessageId),
    /** The outside app that posted it for the user; an older owner drops the mark. */
    via: Schema.optionalKey(ChannelVia),
  }),
  op("amend", {
    messageId: ChannelMessageId,
    author: ChannelParticipant,
    text: ChannelMessageText,
    amendedAt: IsoDateTime,
  }),
  op("join", { member: ChannelMemberRef, title: Schema.String, by: ChannelParticipant }),
  op("remove", {
    member: ChannelMemberRef,
    by: ChannelParticipant,
    reason: Schema.optionalKey(Schema.String),
  }),
  op("release", {}),
  op("react", {
    messageId: ChannelMessageId,
    by: ChannelParticipant,
    /** The reaction's kind, a string so one the owner does not know drops only this op. */
    reaction: Schema.String,
    remove: Schema.optionalKey(Schema.Boolean),
    at: IsoDateTime,
  }),
  op("pin", {
    messageId: ChannelMessageId,
    by: ChannelParticipant,
    /** Unpins. */
    remove: Schema.optionalKey(Schema.Boolean),
    at: IsoDateTime,
  }),
] as const;

/** A change made on a mirror that only the owner can make authoritative. */
export const ChannelSyncOp = Schema.Union(channelSyncOpMembers);
export type ChannelSyncOp = typeof ChannelSyncOp.Type;

/** Mirror to owner, for one channel the sender mirrors from the receiver. */
export const ChannelSyncMirrored = Schema.Struct({
  channelId: ChannelId,
  afterSeq: ChannelMessageSeq,
  revision: NonNegativeInt,
  /** Kinds this build does not know (a newer mirror's) are skipped, and acknowledged by `lastOpSeq`. */
  ops: ForwardCompatibleUnionArray(channelSyncOpMembers, "kind"),
  /** The highest op seq in `ops`, unknown kinds included. */
  lastOpSeq: NonNegativeInt,
  /** The sender's own members of the channel: their titles and read markers. */
  readMarkers: Schema.Array(
    Schema.Struct({ threadId: ThreadId, title: Schema.String, lastReadSeq: ChannelMessageSeq }),
  ),
  /** The sender will not take part in this channel, and says why. */
  refused: Schema.optionalKey(Schema.String),
});
export type ChannelSyncMirrored = typeof ChannelSyncMirrored.Type;

const ChannelSyncFileRef = {
  channelId: ChannelId,
  messageId: ChannelMessageId,
  attachmentId: ChatAttachmentId,
};

/**
 * Attachment bytes, pulled: each side asks for the files the other holds and it lacks, and the
 * other answers in its next envelope. A sender that omits `files` (an older build) neither asks
 * nor answers, and is sent none.
 */
export const ChannelSyncFiles = Schema.Struct({
  /** Files the sender lacks and the receiver holds, each to be continued from `offset`. */
  wants: Schema.Array(Schema.Struct({ ...ChannelSyncFileRef, offset: NonNegativeInt })),
  /** Pieces of files the receiver asked for. */
  chunks: Schema.Array(
    Schema.Struct({
      ...ChannelSyncFileRef,
      offset: NonNegativeInt,
      /** The whole file's size. */
      size: NonNegativeInt,
      /** Base64. */
      data: Schema.String,
      /** The whole file's SHA-256, hex, on the piece that ends it. */
      sha256: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Files the receiver asked for that the sender cannot give; they are not asked for again. */
  missing: Schema.Array(Schema.Struct(ChannelSyncFileRef)),
});
export type ChannelSyncFiles = typeof ChannelSyncFiles.Type;

export const ChannelSyncEnvelope = Schema.Struct({
  /** The sending environment. */
  from: EnvironmentId,
  owned: Schema.Array(ChannelSyncOwned),
  mirrored: Schema.Array(ChannelSyncMirrored),
  files: Schema.optionalKey(ChannelSyncFiles),
});
export type ChannelSyncEnvelope = typeof ChannelSyncEnvelope.Type;

export class ChannelError extends Schema.TaggedError<ChannelError>()("ChannelError", {
  message: Schema.String,
  channelId: Schema.optional(ChannelId),
  cause: Schema.optional(Schema.Defect()),
}) {}
