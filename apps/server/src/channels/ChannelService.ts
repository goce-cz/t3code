import {
  ChannelError,
  ChannelId,
  type ChannelMarkReadInput,
  type ChannelMember,
  type ChannelMemberRef,
  type ChannelMessage,
  ChannelMessageId,
  type ChannelMessagesPage,
  ChannelParticipant,
  type ChannelPostResult,
  type ChannelRef,
  type ChannelShell,
  type ChannelStreamEvent,
  type ChannelsStreamEvent,
  EnvironmentId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { channelMentionTags, normalizeChannelMentions } from "./channelMentions.ts";

/** Consecutive agent messages without one from the user before agents stop being woken. */
const FUSE_AGENT_MESSAGES = 20;
const PAGE_MESSAGES = 50;
const PAGE_BYTES = 64 * 1024;
const PENDING_MESSAGES = 200;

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
];

type Actor = ChannelParticipant;
// The server only sends known frames; the wire unions also admit unknown ones for older clients.
type ChannelsEvent = Extract<ChannelsStreamEvent, { readonly type: string }>;
type ChannelEvent = Extract<ChannelStreamEvent, { readonly type: string }>;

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
    /** An agent's channel takes its thread's runtime mode; the user names the mode. */
    readonly create: (
      actor: Actor,
      input: {
        readonly ownerEnvironmentId: EnvironmentId;
        readonly name: string;
        readonly description: string;
        readonly permissionLevel?: RuntimeMode | undefined;
      },
    ) => Effect.Effect<ChannelShell, ChannelError>;
    readonly post: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        readonly text: string;
      },
    ) => Effect.Effect<ChannelPostResult, ChannelError>;
    /**
     * Only the author amends; the original text stays. The tags follow the amended text, but an
     * amendment wakes no one: delivery follows posts only.
     */
    readonly amend: (
      actor: Actor,
      input: {
        readonly channel: ChannelRef;
        readonly messageId: ChannelMessageId;
        readonly text: string;
      },
    ) => Effect.Effect<ChannelMessage, ChannelError>;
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
    /** The thread must run in the channel's permission level. Inviting a member again is a no-op. */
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
    readonly delete: (channel: ChannelRef) => Effect.Effect<void, ChannelError>;
    /** Moves the user's read marker, backwards too. */
    readonly markRead: (input: ChannelMarkReadInput) => Effect.Effect<void, ChannelError>;
    /** Moves a member's read marker forward once messages entered its context. */
    readonly advanceReadMarker: (input: {
      readonly channel: ChannelRef;
      readonly member: ChannelMemberRef;
      readonly lastReadSeq: number;
    }) => Effect.Effect<void, ChannelError>;
    readonly releaseHold: (channel: ChannelRef) => Effect.Effect<void, ChannelError>;
    /** Channels whose members may have something new to deliver: posts, invites, releases. */
    readonly deliveryTriggers: Stream.Stream<ChannelId>;
    readonly memberRefs: (
      channelId?: ChannelId,
    ) => Effect.Effect<ReadonlyArray<ChannelMemberRef>, ChannelError>;
    /** Every channel of the member, with what it has not received yet, oldest first. */
    readonly pendingDelivery: (
      member: ChannelMemberRef,
    ) => Effect.Effect<ReadonlyArray<PendingChannelDelivery>, ChannelError>;
    /** Moves read markers forward and clears delivered invite notices, in one transaction. */
    readonly recordDelivery: (
      member: ChannelMemberRef,
      delivered: ReadonlyArray<{
        readonly channelId: ChannelId;
        readonly throughSeq: number;
        readonly invite: boolean;
      }>,
    ) => Effect.Effect<void, ChannelError>;
    /** Removes the thread from its channels; with `keepLevel`, only from those of another level. */
    readonly removeThreadMemberships: (
      member: ChannelMemberRef,
      keepLevel?: RuntimeMode,
    ) => Effect.Effect<ReadonlyArray<ChannelId>, ChannelError>;
    /** The channels an agent is in, with what it has not read yet. */
    readonly memberChannels: (
      member: ChannelMemberRef,
    ) => Effect.Effect<ReadonlyArray<MemberChannel>, ChannelError>;
    /**
     * What a member reads: the oldest messages after its read marker (`unread`), those before
     * `before`, or the newest page. Only members read; the read marker stays where it was.
     */
    readonly memberRead: (
      member: ChannelMemberRef,
      input: {
        readonly channel: ChannelRef;
        readonly unread?: boolean | undefined;
        readonly before?: number | undefined;
      },
    ) => Effect.Effect<MemberReadPage, ChannelError>;
  }
>()("t3/channels/ChannelService") {}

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
  /** The agent members, the receiving one included. */
  readonly members: ReadonlyArray<ChannelMember>;
  /** After the read marker, oldest first, at most `PENDING_MESSAGES`. */
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** More messages exist after `messages`. */
  readonly more: boolean;
}

export interface MemberReadPage extends ChannelMessagesPage {
  readonly name: string;
  readonly description: string;
  readonly members: ReadonlyArray<ChannelMember>;
  /** The member's read marker before this read. */
  readonly lastReadSeq: number;
  /** Messages newer than this page exist. */
  readonly more: boolean;
}

type ChannelChange =
  | { readonly _tag: "shell"; readonly channelId: ChannelId }
  | { readonly _tag: "deleted"; readonly channelId: ChannelId }
  | { readonly _tag: "event"; readonly channelId: ChannelId; readonly event: ChannelEvent };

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
}

interface MemberRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly lastReadSeq: number;
}

const decodeRuntimeMode = Schema.decodeUnknownEffect(RuntimeMode);
const TagsJson = Schema.fromJsonString(Schema.Array(ChannelParticipant));
const decodeTags = Schema.decodeUnknownEffect(TagsJson);
const encodeTags = Schema.encodeEffect(TagsJson);
const ParticipantJson = Schema.fromJsonString(ChannelParticipant);
const decodeParticipant = Schema.decodeUnknownEffect(ParticipantJson);
const encodeParticipant = Schema.encodeEffect(ParticipantJson);

const fail = (message: string, extra?: { channelId?: ChannelId; cause?: unknown }) =>
  new ChannelError({ message, ...extra });

const sameMember = (left: ChannelMemberRef, right: ChannelMemberRef) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

const memberRef = (row: { environmentId: string; threadId: string }): ChannelMemberRef => ({
  environmentId: EnvironmentId.make(row.environmentId),
  threadId: ThreadId.make(row.threadId),
});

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

const makeWithFilename = Effect.fn("ChannelService.make")(function* (filename: string) {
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

  const storageError =
    (message: string, channelId?: ChannelId) =>
    <A, R>(
      effect: Effect.Effect<A, ChannelError | SqlError | Schema.SchemaError, R>,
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
      ChannelError | SqlError | Schema.SchemaError,
      R
    >,
  ) {
    const sql = yield* database;
    const committed = yield* sql.withTransaction(write(sql)).pipe(
      storageError(message, channelId),
      Effect.tap((value) => publish(value.changes)),
    );
    return committed.result;
  }, Effect.uninterruptible);

  const requireLocalOwner = (ownerEnvironmentId: EnvironmentId, channelId?: ChannelId) =>
    ownerEnvironmentId === localEnvironmentId
      ? Effect.void
      : Effect.fail(
          fail(
            "Only channels owned by this environment are available. Channels on linked environments are not supported yet.",
            channelId === undefined ? {} : { channelId },
          ),
        );
  const requireLocal = (channel: ChannelRef) =>
    requireLocalOwner(channel.ownerEnvironmentId, channel.channelId);

  // The helpers below run inside an operation's span (and per row); their sqlite spans suffice.
  const requireLocalThread = Effect.fnUntraced(function* (member: ChannelMemberRef) {
    if (member.environmentId !== localEnvironmentId) {
      return yield* fail("Only threads on this environment can be channel members for now.");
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
      SELECT last_seq AS "lastSeq", permission_level AS "permissionLevel",
        consecutive_agent_messages AS "consecutiveAgentMessages", delivery_held AS "deliveryHeld"
      FROM channels WHERE channel_id = ${channelId}
    `;
    if (row === undefined) return yield* fail(`No channel has id ${channelId}.`, { channelId });
    return row;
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
    const tags = channelMentionTags(text, author, members);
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
    } satisfies ChannelMessage;
  });

  const messageColumns = `message_id AS "id", seq, author_kind AS "authorKind",
    author_environment_id AS "authorEnvironmentId", author_thread_id AS "authorThreadId", text,
    tags_json AS "tagsJson", created_at AS "createdAt", amended_text AS "amendedText",
    amended_at AS "amendedAt"`;

  /** The newest messages before `before`, bounded by count and by bytes before decoding. */
  const readPage = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    channelId: ChannelId,
    before: number,
  ) {
    const rows = yield* sql<MessageRow>`
      SELECT ${sql.literal(messageColumns)} FROM (
        SELECT *, SUM(length(CAST(text AS BLOB)) + COALESCE(length(CAST(amended_text AS BLOB)), 0)
            + length(tags_json)) OVER (ORDER BY seq DESC) AS running_bytes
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
    const messages = yield* Effect.forEach(rows, toMessage);
    // Seqs run 1, 2, 3, ... with no gaps, so the oldest one loaded says whether more exist.
    const oldest = messages[0]?.seq;
    return { messages, before: oldest !== undefined && oldest > 1 ? oldest : null };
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
    return yield* toMessage(row);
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

  /** Titles change after a member joins, so read them from the threads when listing. */
  const withCurrentTitle = (row: MemberRow): Effect.Effect<ChannelMember> =>
    (row.environmentId === localEnvironmentId
      ? threads.getThreadShell(ThreadId.make(row.threadId)).pipe(
          Effect.map((shell) => shell?.title ?? row.title),
          Effect.orElseSucceed(() => row.title),
        )
      : Effect.succeed(row.title)
    ).pipe(Effect.map((title) => ({ ...memberRef(row), title, lastReadSeq: row.lastReadSeq })));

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
            Stream.filter((change) => change._tag !== "event"),
            Stream.mapEffect((change): Effect.Effect<ChannelsEvent, ChannelError> =>
              Effect.gen(function* () {
                const ref = {
                  ownerEnvironmentId: localEnvironmentId,
                  channelId: change.channelId,
                };
                const shell =
                  change._tag === "deleted"
                    ? undefined
                    : yield* readShell(sql, change.channelId).pipe(
                        storageError("Could not read the channel.", change.channelId),
                      );
                return shell === undefined
                  ? { type: "removed", channel: ref }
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
        yield* requireLocal(channel);
        const sql = yield* database;
        const { channelId } = channel;
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot = yield* Effect.gen(function* () {
          const row = yield* readChannelRow(sql, channelId);
          const [userState] = yield* sql<{ readonly lastReadSeq: number }>`
            SELECT user_last_read_seq AS "lastReadSeq" FROM channels WHERE channel_id = ${channelId}
          `;
          const page = yield* readPage(sql, channelId, row.lastSeq + 1);
          const members = yield* readMembers(sql, channelId);
          return { row, page, members, userLastReadSeq: userState?.lastReadSeq ?? 0 };
        }).pipe(storageError("Could not read the channel.", channelId));
        const members = yield* Effect.forEach(snapshot.members, withCurrentTitle);
        const first: ChannelEvent = {
          type: "snapshot",
          ...snapshot.page,
          members,
          userLastReadSeq: snapshot.userLastReadSeq,
        };
        const loadedThrough = snapshot.row.lastSeq;
        return Stream.concat(
          Stream.make(first),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.channelId === channelId),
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
      yield* requireLocal(channel);
      const sql = yield* database;
      return yield* Effect.gen(function* () {
        yield* readChannelRow(sql, channel.channelId);
        return yield* readPage(sql, channel.channelId, before);
      }).pipe(storageError("Could not read the channel's messages.", channel.channelId));
    },
  );

  const create: ChannelService["Service"]["create"] = Effect.fn("ChannelService.create")(
    function* (actor, input) {
      yield* requireLocalOwner(input.ownerEnvironmentId);
      const creator = actor.kind === "agent" ? yield* requireLocalThread(actor) : null;
      const permissionLevel = creator?.runtimeMode ?? input.permissionLevel;
      if (permissionLevel === undefined) {
        return yield* fail("A channel created by the user needs a permission level.");
      }
      const channelId = ChannelId.make(`channel:${yield* random.uuidV4()}`);
      const createdAt = yield* now;
      return yield* commit("Could not create the channel.", channelId, (sql) =>
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO channels (channel_id, owner_environment_id, name, description,
              permission_level, created_at)
            VALUES (${channelId}, ${input.ownerEnvironmentId}, ${input.name},
              ${input.description}, ${permissionLevel}, ${createdAt})
          `;
          if (actor.kind === "agent" && creator !== null) {
            yield* sql`
              INSERT INTO channel_members (channel_id, environment_id, thread_id, title, joined_at)
              VALUES (${channelId}, ${actor.environmentId}, ${actor.threadId}, ${creator.title},
                ${createdAt})
            `;
          }
          const shell = yield* readShell(sql, channelId);
          if (shell === undefined)
            return yield* fail("The new channel disappeared.", { channelId });
          return { result: shell, changes: [{ _tag: "shell", channelId }] };
        }),
      );
    },
  );

  const post: ChannelService["Service"]["post"] = Effect.fn("ChannelService.post")(
    function* (actor, input) {
      const { channelId } = input.channel;
      yield* requireLocal(input.channel);
      const messageId = ChannelMessageId.make(`channel-message:${yield* random.uuidV4()}`);
      const createdAt = yield* now;
      return yield* commit("Could not post the message.", channelId, (sql) =>
        Effect.gen(function* () {
          const row = yield* readChannelRow(sql, channelId);
          yield* requireActorMember(sql, channelId, actor);
          const { text, tags, tagsJson } = yield* mentionsOf(sql, channelId, actor, input.text);
          const seq = row.lastSeq + 1;
          yield* sql`
          INSERT INTO channel_messages (channel_id, seq, message_id, author_kind,
            author_environment_id, author_thread_id, text, tags_json, tags_user, created_at)
          VALUES (${channelId}, ${seq}, ${messageId}, ${actor.kind},
            ${actor.kind === "agent" ? actor.environmentId : null},
            ${actor.kind === "agent" ? actor.threadId : null}, ${text}, ${tagsJson},
            ${tags.some((tag) => tag.kind === "user") ? 1 : 0}, ${createdAt})
        `;
          const wasHeld = row.deliveryHeld === 1;
          const consecutive = actor.kind === "user" ? 0 : row.consecutiveAgentMessages + 1;
          const deliveryHeld = wasHeld || consecutive >= FUSE_AGENT_MESSAGES;
          yield* sql`
          UPDATE channels
          SET last_seq = ${seq}, latest_message_at = ${createdAt},
            consecutive_agent_messages = ${consecutive}, delivery_held = ${deliveryHeld ? 1 : 0},
            user_last_read_seq = CASE WHEN ${actor.kind} = 'user' THEN ${seq}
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
          };
          const events: Array<ChannelEvent> = [{ type: "message.posted", message }];
          if (actor.kind === "user" || movedAgentMarker) {
            events.push({ type: "readMarker.moved", reader: actor, lastReadSeq: seq });
          }
          if (deliveryHeld !== wasHeld) events.push({ type: "hold.changed", deliveryHeld });
          return {
            result: { message, deliveryHeld },
            changes: [
              ...events.map((event) => ({ _tag: "event" as const, channelId, event })),
              { _tag: "shell", channelId },
            ],
          };
        }),
      );
    },
  );

  const amend: ChannelService["Service"]["amend"] = Effect.fn("ChannelService.amend")(
    function* (actor, input) {
      const { channelId } = input.channel;
      yield* requireLocal(input.channel);
      const amendedAt = yield* now;
      return yield* commit("Could not amend the message.", channelId, (sql) =>
        Effect.gen(function* () {
          const original = yield* readMessage(sql, channelId, input.messageId);
          const author = original.author;
          const isAuthor =
            author.kind === actor.kind &&
            (actor.kind === "user" || (author.kind === "agent" && sameMember(author, actor)));
          if (!isAuthor) {
            return yield* fail("Only the author of a message can amend it.", { channelId });
          }
          const { text, tags, tagsJson } = yield* mentionsOf(sql, channelId, actor, input.text);
          yield* sql`
          UPDATE channel_messages SET amended_text = ${text}, amended_at = ${amendedAt},
            tags_json = ${tagsJson}, tags_user = ${tags.some((tag) => tag.kind === "user") ? 1 : 0}
          WHERE channel_id = ${channelId} AND message_id = ${input.messageId}
        `;
          const message: ChannelMessage = {
            ...original,
            tags,
            amendment: { text, amendedAt },
          };
          return {
            result: message,
            changes: [{ _tag: "event", channelId, event: { type: "message.amended", message } }],
          };
        }),
      );
    },
  );

  const update: ChannelService["Service"]["update"] = Effect.fn("ChannelService.update")(
    function* (actor, input) {
      const { channelId } = input.channel;
      yield* requireLocal(input.channel);
      return yield* commit("Could not update the channel.", channelId, (sql) =>
        Effect.gen(function* () {
          yield* readChannelRow(sql, channelId);
          yield* requireActorMember(sql, channelId, actor);
          yield* sql`
            UPDATE channels
            SET name = COALESCE(${input.name ?? null}, name),
              description = COALESCE(${input.description ?? null}, description)
            WHERE channel_id = ${channelId}
          `;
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
    yield* requireLocal(input.channel);
    const archivedAt = input.archived ? yield* now : null;
    return yield* commit("Could not archive the channel.", channelId, (sql) =>
      Effect.gen(function* () {
        yield* readChannelRow(sql, channelId);
        yield* requireActorMember(sql, channelId, actor);
        yield* sql`
          UPDATE channels SET archived_at = ${archivedAt} WHERE channel_id = ${channelId}
        `;
        return { result: undefined, changes: [{ _tag: "shell", channelId }] };
      }),
    );
  });

  const inviteMember: ChannelService["Service"]["inviteMember"] = Effect.fn(
    "ChannelService.inviteMember",
  )(function* (actor, input) {
    const { channelId } = input.channel;
    yield* requireLocal(input.channel);
    const thread = yield* requireLocalThread(input.member);
    const joinedAt = yield* now;
    const invitedBy = yield* encodeParticipant(actor).pipe(
      Effect.mapError((cause) => fail("The inviter is invalid.", { channelId, cause })),
    );
    return yield* commit("Could not invite the member.", channelId, (sql) =>
      Effect.gen(function* () {
        const row = yield* readChannelRow(sql, channelId);
        yield* requireActorMember(sql, channelId, actor);
        if (thread.runtimeMode !== row.permissionLevel) {
          return yield* fail(
            `Thread ${input.member.threadId} runs in ${thread.runtimeMode} mode and this channel is for ${row.permissionLevel} threads. Members must run in exactly the channel's mode.`,
            { channelId },
          );
        }
        const inserted = yield* sql`
          INSERT INTO channel_members (channel_id, environment_id, thread_id, title,
            last_read_seq, joined_at, invited_by_json)
          VALUES (${channelId}, ${input.member.environmentId}, ${input.member.threadId},
            ${thread.title}, ${row.lastSeq}, ${joinedAt}, ${invitedBy})
          ON CONFLICT DO NOTHING
          RETURNING 1
        `;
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
          title: thread.title,
          lastReadSeq: current.lastReadSeq,
        };
        return {
          result: member,
          changes:
            inserted.length === 0
              ? []
              : [
                  { _tag: "event", channelId, event: { type: "member.changed", member } },
                  { _tag: "shell", channelId },
                ],
        };
      }),
    );
  });

  const removeMember: ChannelService["Service"]["removeMember"] = Effect.fn(
    "ChannelService.removeMember",
  )(function* (actor, input) {
    const { channelId } = input.channel;
    yield* requireLocal(input.channel);
    return yield* commit("Could not remove the member.", channelId, (sql) =>
      Effect.gen(function* () {
        yield* readChannelRow(sql, channelId);
        yield* requireActorMember(sql, channelId, actor);
        const removed = yield* sql`
          DELETE FROM channel_members
          WHERE channel_id = ${channelId} AND environment_id = ${input.member.environmentId}
            AND thread_id = ${input.member.threadId}
          RETURNING 1
        `;
        if (removed.length === 0) {
          return yield* fail(`Thread ${input.member.threadId} is not a member of this channel.`, {
            channelId,
          });
        }
        return {
          result: undefined,
          changes: [
            {
              _tag: "event",
              channelId,
              event: {
                type: "member.removed",
                member: {
                  environmentId: input.member.environmentId,
                  threadId: input.member.threadId,
                },
              },
            },
            { _tag: "shell", channelId },
          ],
        };
      }),
    );
  });

  const setUserFlag = (column: "muted" | "pinned", channel: ChannelRef, value: boolean) =>
    requireLocal(channel).pipe(
      Effect.andThen(
        commit(`Could not change whether the channel is ${column}.`, channel.channelId, (sql) =>
          sql`
            UPDATE channels SET ${sql(column)} = ${value ? 1 : 0}
            WHERE channel_id = ${channel.channelId}
            RETURNING 1
          `.pipe(
            Effect.flatMap((updated) =>
              updated.length === 0
                ? Effect.fail(
                    fail(`No channel has id ${channel.channelId}.`, {
                      channelId: channel.channelId,
                    }),
                  )
                : Effect.succeed({
                    result: undefined,
                    changes: [{ _tag: "shell" as const, channelId: channel.channelId }],
                  }),
            ),
          ),
        ),
      ),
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
      yield* requireLocal(channel);
      const { channelId } = channel;
      return yield* commit("Could not delete the channel.", channelId, (sql) =>
        Effect.gen(function* () {
          const deleted = yield* sql`
            DELETE FROM channels WHERE channel_id = ${channelId} RETURNING 1
          `;
          if (deleted.length === 0) {
            return yield* fail(`No channel has id ${channelId}.`, { channelId });
          }
          yield* sql`DELETE FROM channel_members WHERE channel_id = ${channelId}`;
          yield* sql`DELETE FROM channel_messages WHERE channel_id = ${channelId}`;
          return { result: undefined, changes: [{ _tag: "deleted", channelId }] };
        }),
      );
    },
  );

  const markRead: ChannelService["Service"]["markRead"] = Effect.fn("ChannelService.markRead")(
    function* (input) {
      const { channelId } = input.channel;
      yield* requireLocal(input.channel);
      return yield* commit("Could not mark the channel read.", channelId, (sql) =>
        Effect.gen(function* () {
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

  const advanceReadMarker: ChannelService["Service"]["advanceReadMarker"] = Effect.fn(
    "ChannelService.advanceReadMarker",
  )(function* (input) {
    const { channelId } = input.channel;
    yield* requireLocal(input.channel);
    return yield* commit("Could not move the read marker.", channelId, (sql) =>
      Effect.gen(function* () {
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
        const event: ChannelEvent = {
          type: "readMarker.moved",
          reader: { kind: "agent", ...input.member },
          lastReadSeq,
        };
        return {
          result: undefined,
          changes: moved.length === 0 ? [] : [{ _tag: "event", channelId, event }],
        };
      }),
    );
  });

  const releaseHold: ChannelService["Service"]["releaseHold"] = Effect.fn(
    "ChannelService.releaseHold",
  )(function* (channel) {
    const { channelId } = channel;
    yield* requireLocal(channel);
    return yield* commit("Could not release the channel.", channelId, (sql) =>
      Effect.gen(function* () {
        const row = yield* readChannelRow(sql, channelId);
        yield* sql`
          UPDATE channels SET delivery_held = 0, consecutive_agent_messages = 0
          WHERE channel_id = ${channelId}
        `;
        const event: ChannelEvent = { type: "hold.changed", deliveryHeld: false };
        return {
          result: undefined,
          changes:
            row.deliveryHeld === 0
              ? []
              : [
                  { _tag: "event", channelId, event },
                  { _tag: "shell", channelId },
                ],
        };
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
            + length(tags_json)) OVER (ORDER BY seq) AS running_bytes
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
    const messages = yield* Effect.forEach(rows, toMessage);
    const oldest = messages[0]?.seq;
    return { messages, before: oldest !== undefined && oldest > 1 ? oldest : null };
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
    yield* requireLocal(input.channel);
    const sql = yield* database;
    const read = yield* Effect.gen(function* () {
      const row = yield* readChannelRow(sql, channelId);
      const [state] = yield* sql<{ readonly lastReadSeq: number }>`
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
        input.unread === true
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
      };
    }).pipe(storageError("Could not read the channel's messages.", channelId));
    return { ...read, members: yield* Effect.forEach(read.members, withCurrentTitle) };
  });

  const deliveryTriggers: ChannelService["Service"]["deliveryTriggers"] = Stream.fromPubSub(
    changes,
  ).pipe(
    Stream.filterMap((change) =>
      change._tag === "event" &&
      (change.event.type === "message.posted" ||
        change.event.type === "member.changed" ||
        (change.event.type === "hold.changed" && !change.event.deliveryHeld))
        ? Result.succeed(change.channelId)
        : Result.fail(change),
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

  const pendingDelivery: ChannelService["Service"]["pendingDelivery"] = Effect.fn(
    "ChannelService.pendingDelivery",
  )(function* (member) {
    const sql = yield* database;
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
      }>`
        SELECT c.channel_id AS "channelId", c.owner_environment_id AS "ownerEnvironmentId",
          c.name, c.description, c.delivery_held AS "deliveryHeld",
          c.permission_level AS "permissionLevel", c.last_seq AS "lastSeq",
          m.last_read_seq AS "lastReadSeq", m.joined_at AS "joinedAt",
          m.invited_by_json AS "invitedByJson"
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
          const members = yield* readMembers(sql, ChannelId.make(row.channelId));
          return {
            members,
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
          if (entry.invite) {
            yield* sql`
              UPDATE channel_members SET invited_by_json = NULL
              WHERE channel_id = ${entry.channelId} AND environment_id = ${member.environmentId}
                AND thread_id = ${member.threadId}
            `;
          }
          if (moved.length > 0) {
            changes.push({
              _tag: "event",
              channelId: entry.channelId,
              event: {
                type: "readMarker.moved",
                reader: { kind: "agent", ...member },
                lastReadSeq: entry.throughSeq,
              },
            });
          }
        }
        return { result: undefined, changes };
      }),
    );
  });

  const removeThreadMemberships: ChannelService["Service"]["removeThreadMemberships"] = Effect.fn(
    "ChannelService.removeThreadMemberships",
  )(function* (member, keepLevel) {
    return yield* commit("Could not remove the thread from its channels.", undefined, (sql) =>
      Effect.gen(function* () {
        const removed = yield* sql<{ readonly channelId: string }>`
          DELETE FROM channel_members
          WHERE environment_id = ${member.environmentId} AND thread_id = ${member.threadId}
            ${
              keepLevel === undefined
                ? sql.literal("")
                : sql`AND channel_id IN (SELECT channel_id FROM channels
                    WHERE permission_level <> ${keepLevel})`
            }
          RETURNING channel_id AS "channelId"
        `;
        const channelIds = removed.map((row) => ChannelId.make(row.channelId));
        return {
          result: channelIds,
          changes: channelIds.flatMap((channelId): Array<ChannelChange> => [
            {
              _tag: "event",
              channelId,
              event: {
                type: "member.removed",
                member: { environmentId: member.environmentId, threadId: member.threadId },
              },
            },
            { _tag: "shell", channelId },
          ]),
        };
      }),
    );
  });

  return ChannelService.of({
    deliveryTriggers,
    memberRefs,
    pendingDelivery,
    recordDelivery,
    removeThreadMemberships,
    memberChannels,
    memberRead,
    subscribeChannels,
    subscribeChannel,
    history,
    create,
    post,
    amend,
    update,
    setArchived,
    inviteMember,
    removeMember,
    setMuted,
    setPinned,
    delete: remove,
    markRead,
    advanceReadMarker,
    releaseHold,
  });
});

/** Keeps `channels.sqlite` beside the main state database. */
export const layer = Layer.effect(
  ChannelService,
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWithFilename(path.join(path.dirname(dbPath), "channels.sqlite"));
  }),
);

export const layerMemory = Layer.effect(ChannelService, makeWithFilename(":memory:"));
