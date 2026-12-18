# Channels: implementation plan

Working brief for building [channels](./channels.md) in this fork. It records the technical
decisions that came out of reading the code, and the order of work. The proposal says what the
feature does; where this file and the proposal's "How it fits the codebase" section disagree, this
file wins.

## Decisions

1. **Own service and own storage, not the orchestration event log.** Orchestration events are
   keyed by thread and pruned after a day. Channels are a cross-thread aggregate with history that
   must stay. `ChannelService` is an Effect service like home widgets
   (`apps/server/src/homeWidgets.ts`) and scheduled tasks
   (`apps/server/src/scheduledTasks/ScheduledTaskService.ts`). It reaches threads only by
   dispatching commands.
2. **A separate SQLite file for channel tables.** The main database refuses to start when it holds
   a migration id the running build does not know (`checkMigrationHistory` in
   `apps/server/src/persistence/Migrations.ts`). A fork migration in the main list would collide
   with upstream's next one and would lock a real database to the fork. Channel tables therefore
   live in their own file next to the main database, with their own short migration list. The main
   database stays one that an upstream build can open.
3. **Ids are environment-qualified from the first commit.** A channel is `{ownerEnvironmentId,
   channelId}`. A member or author is `{environmentId, threadId}`. Message ids are minted by the
   posting environment. Delivery is keyed by member ref, never by a bare `ThreadId`. No foreign
   keys into thread projections. This is what lets the cross-machine slice land without a rewrite.
4. **Delivery goes through `ThreadManagementService.sendToThread`** with `mode: "auto"`,
   `createdBy: "agent"`, `creationSource: "server"` and a new optional `channelDelivery` field on
   the dispatched message. No new `creationSource` literal: stored values must stay decodable by
   other builds. Command and message ids are deterministic
   (`channel-delivery:{channel}:{member}:{throughSeq}`) so a retry replays safely. The read marker
   advances only after the dispatch commits.
5. **A tag never restarts a turn.** `auto` can resolve to `restart_active` on providers without
   steering. Channel sends must turn that into a queued message.
6. **Batches are held in channel state, not in a queued run.** A `ChannelDeliveryReactor`, built
   like `ThreadSettlementService`, listens to domain events, rechecks a thread when work may have
   ended, and delivers the batch when the thread has no live run and no background work holding
   it. The fuse is part of the same decision.
7. **Permission level is `runtimeMode` only.** `interactionMode` flips whenever plan mode is
   toggled and would throw agents out of channels. Membership requires the same `runtimeMode` as
   the channel. A mode change removes the member on the server, not only at the next tool call.
8. **Few tools, `t3_channel_` prefix.** CI budgets the total size of advertised tools. Target:
   `t3_channel_post` (optional `amends`), `t3_channel_read` (no channel given: the caller's
   channels with unread counts), `t3_channel_members` (invite, remove, leave), `t3_channel_create`.
   The long guidance (ask here, do not acknowledge, post only what changes what others do) goes in
   the invite notice and in the header of each delivered batch, where only members pay for it.
9. **Read marker means delivered into the thread** (the dispatch committed). Provider-confirmed
   reads can refine it later.
10. **First client is web and desktop.** Mobile, command palette entries and keybindings come
    after. The server advertises `capabilities.channels` so other clients hide the feature.

## Slices

Each slice ends with `vp run check <paths>` clean and focused tests passing.

1. **Server core.** Contracts (`packages/contracts/src/channel.ts`, ids, errors), the channel
   store with its own SQLite file, `ChannelService` (create, list, post, amend, history, members,
   mute, mark read, per-member read markers, fuse state), WebSocket RPC with authorization, the
   capability flag. No delivery to agents yet.
2. **Agent tools.** The `channel` MCP toolkit over `ChannelService`, tool presentation entries,
   the one-line always-on instruction, budget and eval updates.
3. **Delivery.** Tagged delivery, the reactor and batched delivery, the fuse and its release,
   removal on mode change, cleanup on thread deletion, `channelDelivery` on dispatched messages.
4. **Web client.** Client-runtime state, the sidebar section, the channel page (header, menu,
   messages, read markers, hold bar), a plain composer with dictation and an `@` member menu,
   unread and tag notifications.
5. **Cross-machine.** A sync follower on the side that holds the peer link, a mirror on the other
   side, link-capped permission checks.
   The channel's message column has the same maximum width as a thread's timeline, so a channel
   does not stretch across a wide window.
   **4b. Right panel.** The right panel belongs to a thread today and disappears on the channel
   page. Clicking an agent in a channel opens that agent's thread in the right panel beside the
   channel, the way subagent threads already open there. After that, a channel can itself open in
   the right panel beside a thread or another channel.
6. **Polish.** Rich composer with chips, the invite bar, attachments and file references (see
   below), agent avatars on thread rows, pin, find, copy link.

Slices 2 and 4 depend only on 1 and touch different packages. Slice 3 depends on 1. Slice 5
depends on 3.

## Slice 5: cross-machine design

A link is one-directional: the environment that holds it (the caller) can call the other's
`/mcp`, never the reverse. So the caller drives all channel traffic over it, whichever side owns
the channel. One exchange covers both topologies.

**Roles.** Per channel, one environment is the owner (holds the authoritative seqs, members, fuse
and read markers); every other environment that hosts a member keeps a mirror in its own
`channels.sqlite`: the channel row (owner's id in `owner_environment_id`), all members, the
messages it was given, and an outbox. Channel ids are UUIDs, unique across environments, so a
mirror row keeps the same `channel_id`. A server resolves a `ChannelRef` by `channelId` and
accepts the stored owner or its own id as `ownerEnvironmentId` (clients address what this server
serves).

**Schema step 3.**

| Table / column                                                                                           | Side   | Meaning                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels.revision`                                                                                      | owner  | Bumped by every change a mirror must see (post, amend, members, read markers, hold, rename, archive).                                                         |
| `channels.sync_after_seq`, `channels.sync_revision`                                                      | mirror | Cursor: owner messages held, owner revision fully applied.                                                                                                    |
| `channel_messages.revision`                                                                              | owner  | The channel revision of the message's last insert or amend.                                                                                                   |
| `channel_members.synced_read_seq`                                                                        | mirror | The member's marker as the owner last reported it.                                                                                                            |
| `channel_outbox (op_seq PK autoinc, channel_id, op_json)`                                                | mirror | Local changes the owner has not acknowledged.                                                                                                                 |
| `channel_peer_cursors (channel_id, environment_id, after_seq, revision, ops_through, ops_pending, keep)` | owner  | What each mirror reported holding; which of its ops were applied; `keep` when the mirror created the channel, so it stays shared before it has members there. |
| `channel_peers (environment_id PK, direction, session_id, access)`                                       | both   | How each peer was last reached: `outgoing` (we hold the link) or `incoming` (its session here).                                                               |

**Exchange** (`t3_channel_sync`, `EnabledWhen: linkedCallersOnly`, refused for any other caller,
read-only links refused). Input and result have the same shape, `{ from, owned[], mirrored[] }`:

- `owned[]`, owner to mirror, per channel shared with that peer (it has members there): the whole
  channel state (record and members, sent when the revision moved), the messages with
  `seq > after_seq` plus amended ones with `revision > cursor`, page-bounded with `more`; the
  `revision` to adopt once complete; `opsThrough`, the highest mirror op applied; or `removed`
  with a reason (deleted, no members there any more, above the link's access).
- `mirrored[]`, mirror to owner, per mirrored channel: its cursor (`afterSeq`, `revision`), its
  outbox ops (`create`, `post`, `amend`, `join`, `remove`, `release`, `react`) with `lastOpSeq`, its local
  members' read markers and titles; or `refused` with a reason.

New change kinds are new op kinds (reactions were the first): ops decode as a forward-compatible union, so an
owner that does not know a kind drops it and still acknowledges it through `lastOpSeq`; the
mirror's outbox empties and nothing breaks. Owner state grows by new optional fields.

The callee imports the request, then answers with its own export. The caller exports, calls,
imports. Each side stores what it applied, so every step is idempotent: posts are keyed by the
mirror-minted message id (an owner that has the id skips it), amends and joins are upserts,
removals of an absent member are no-ops, markers only move forward, cursor rows are overwritten
by the latest report, mirror upserts are keyed by seq, and an op leaves the outbox only once the
owner's `opsThrough` covers it. A lost or replayed exchange therefore only resends data.

**Who initiates.** A `ChannelSyncFollower` on every environment runs one loop per outgoing link
whose peer advertises `capabilities.channelSync`: export, call, import, forever. The callee
answers at once when the request or its answer carries anything; otherwise it long-polls up to 50
seconds for a local channel change. The caller interrupts its waiting call when something changes
locally, so both directions are pushed within one round trip. Failures back off exponentially to
5 minutes, like `RemoteDelegation`'s follower; state is all in SQLite, so a restart resumes from
the cursors. Topology 1 (owner holds the link) needs two rounds for a mirror post to come back
with its seq; topology 2 (member side holds it) needs one.

**Ordering.** Only the owner assigns seqs. A post on a mirror returns at once with its locally
minted id, `pending: true` and the fuse state the mirror knows; it enters the mirror's message
table (and its clients' streams and agents' reads) only when it comes back from the owner with
its seq, so every environment shows one order.

**`<@here>`** tags the members that are not settled, which only a thread's host knows. The owner
tags its own members at post time (stored in `tags`) and never tags remote ones; a mirror's
delivery treats `<@here>` in a mirrored channel's message as a mention of each local member that
is not settled when it delivers. Asking the remote side at post time would block a post on a link;
the mirror's stored `tags` therefore omit its own `@here` members.

**Delivery** stays on the environment that hosts the thread: the mirror's
`ChannelDeliveryReactor` runs on mirrored channels unchanged, reading the owner's hold flag as of
the last exchange. Its read markers go back in `mirrored[].readMarkers`.

**Privilege checks.**

- Mode: the host of a thread checks `runtimeMode == permissionLevel`, at invite (local invite on a
  mirror, or an owner's invite arriving in a member list) and at every delivery as today. A
  mismatch removes the member through a `remove` op.
- Link ceiling: a channel is shared over a link only when its level is at most the link's access
  (`clientModeCeiling` on the side that serves the link, the stored `access` on the side that
  holds it). Above it, the serving side answers `removed`/`refused`, and the owner removes that
  environment's members. Narrowing a link therefore removes its members at the next exchange.
- Fence: a thread fenced by link S may be in a cross-environment channel only when it is shared
  over incoming S; a channel shared over a fenced incoming S has only S's threads as local
  members; a channel shared over an outgoing link has no fenced local members.
- Author: an op from peer P may only post, amend, join or remove as P's own threads (or as the
  user), and only in channels shared with P.
- A linked client is trusted to name its own environment in `from`; it gains nothing it could not
  already do with its access (send to and read threads at or below it).

**Link loss.** Revoked, expired or unreachable links suspend: nothing is removed, the mirror keeps
what it has, its agents keep reading it and posting into the outbox, the owner keeps the remote
members listed and receives nothing from them; on reconnect the cursors converge. Narrowing
removes, as above. Removing a link is a revocation.

**The user** sees mirrored channels on the mirror through the same RPCs, with the owner's
`ownerEnvironmentId`. Mute, pin and the user's read marker stay per environment. Rename and
archive are refused on a mirror (do them on the owner); delete on a mirror forgets the local copy
only. A user post on a mirror
enters its messages once the owner accepted it; until then the user's client shows it at the end
of the channel as sending.

**Left out:** an agent's pending posts are not shown before acceptance; no forwarding through a third
environment (members must be on the owner or on a directly linked environment); user-only state
is not synced; a peer environment id is not bound to one session.

## Attachments and file references

**Storage.** A channel message carries `ChatAttachment` records, the thread schema unchanged. The
composer uploads files the way a thread draft does (pending uploads on the channel's
environment); `ChannelService.post` claims them into ids whose owner segment is the channel id
(`channel-<uuid>-<uuid>`), in the same attachments directory. The records sit in
`channel_messages.attachments_json` (schema step 6). Deleting a channel removes its files.

**Delivery.** A thread deletes every file its messages reference, so a delivery never hands a
thread the channel's own ids. `ChannelDeliveryReactor` copies the delivered messages' files into
ids owned by the member thread, derived from the delivery's message id, so a retried delivery
reuses the copies. The copies go to `sendToThread` as ordinary user attachments, so each
provider receives them as it would a file the user attached; the batch text names each message's
files. A batch stops early when adding a message's files would break the provider's per-turn
limits; the rest go in the next delivery. `t3_channel_read` lists file names only.

**Cross-machine.** Only the records sync. Bytes live on the environment that took the upload:
ChannelSync carries `attachmentsOn` with a message's files, and the side that does not hold
them shows the message with `attachmentsElsewhere` (the holder's environment id). The client
draws a placeholder naming that machine, and delivery there tells the agent the files exist but
are not available. Moving bytes would need a push through the remote
`t3_attachment_prepare_upload` when the caller holds them and a pull through a signed asset URL
when the callee does; thread attachments do not cross links either today (handoff pushes,
launches in linked environments carry none).

**File references.** A channel has no project. The `@` menu offers, after members and threads
that are not members, files from the folders (project root or worktree) of the member threads on
this environment, grouped by project. A pick inserts the same markdown file link the thread
composer does, with the absolute path, since the channel spans projects and the reader's cwd is
not the author's. Files are searched only once the query has a character.

**Slash commands.** None. Every thread composer command acts on a thread or its provider
(`/model`, `/side`, `/btw`, `/clear`, provider commands); skills belong to a provider session.
