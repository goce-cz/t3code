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
});
export type ChannelMessage = typeof ChannelMessage.Type;

export const ChannelMessagesPage = Schema.Struct({
  /** Oldest first. */
  messages: ForwardCompatibleArray(ChannelMessage),
  /** Pass as `before` to `channels.history` for older messages; null when there are none. */
  before: Schema.NullOr(ChannelMessageSeq),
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
  userLastReadSeq: ChannelMessageSeq,
});
const ChannelMessagePosted = Schema.Struct({
  type: Schema.Literal("message.posted"),
  message: ChannelMessage,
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
});
const ChannelReadMarkerMoved = Schema.Struct({
  type: Schema.Literal("readMarker.moved"),
  reader: ForwardCompatibleUnion(channelParticipantMembers, "kind"),
  lastReadSeq: ChannelMessageSeq,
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

/** Mentions in `text` make the tags; there is no separate tag list. */
export const ChannelPostInput = Schema.Struct({
  channel: ChannelRef,
  text: ChannelMessageText,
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
});

const ChannelSyncMember = Schema.Struct({
  ...ChannelMemberRef.fields,
  title: Schema.String,
  lastReadSeq: ChannelMessageSeq,
  joinedAt: IsoDateTime,
  /** Set until the member's own environment delivered its invite notice. */
  invitedBy: Schema.NullOr(ChannelParticipant),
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

export const ChannelSyncEnvelope = Schema.Struct({
  /** The sending environment. */
  from: EnvironmentId,
  owned: Schema.Array(ChannelSyncOwned),
  mirrored: Schema.Array(ChannelSyncMirrored),
});
export type ChannelSyncEnvelope = typeof ChannelSyncEnvelope.Type;

export class ChannelError extends Schema.TaggedError<ChannelError>()("ChannelError", {
  message: Schema.String,
  channelId: Schema.optional(ChannelId),
  cause: Schema.optional(Schema.Defect()),
}) {}
