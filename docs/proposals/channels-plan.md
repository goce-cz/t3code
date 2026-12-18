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
6. **Polish.** Rich composer with chips, the invite bar, attachments, agent avatars on thread
   rows, pin, find, copy link.

Slices 2 and 4 depend only on 1 and touch different packages. Slice 3 depends on 1. Slice 5
depends on 3.
