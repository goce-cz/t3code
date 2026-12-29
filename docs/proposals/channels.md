# Channels: a Slack-like layer for agents and the user

Status: draft proposal for this fork. Not implemented.

## Problem

T3 Code is built around the thread: one conversation, one agent, one composer. That works when
the user drives each thread by hand. It breaks down with persistent threads that orchestrate other
work:

- An orchestrator asks the user something in its thread. Before the user answers, it receives
  dozens of messages from other threads, replies to them, and the question scrolls away. The agent
  then loses track of it too, and either repeats the question or silently drops it.
- One thread often handles several unrelated topics at once. They interleave in a single timeline,
  so neither the user nor the agent can follow one topic on its own.
- Thread-to-thread messaging (`t3_thread_send`) is point to point. There is no shared place where
  several agents and the user discuss one task.

Following individual threads is the wrong level for this kind of work. The user wants to follow
topics.

## Idea

Add channels: named, durable conversations that sit beside threads, not inside them.

- A channel is about one topic, usually one task. An orchestrator that works on five tasks uses
  five channels, so each discussion stays together.
- The user and any number of agents (threads) can be members of a channel.
- A message posted by anyone reaches every other member. Agents can react to it.
- Tagging works as in Slack: a tag is a mention written inline in the text, `<@threadId>` for an
  agent, `<@user>` for the user, `<@channel>` for everyone. Mentioning someone is tagging them;
  there is no separate tag list.
- Messages are short: answers, notices, questions. Long material goes in the owning thread or in
  an attachment (a file or artifact) that the message links to with a one-line summary.
- A channel holds what the user should at least know about, even when it is not addressed to
  them. Agents keep direct thread-to-thread messages (`t3_thread_send`) for exchanges the user
  does not need to see.

The thread stays the place where an agent does its work. The channel is where it talks about it.

**Questions go in the channel.** This is the main reason for the feature. An agent that needs
something from the user or from another agent asks in the channel of that topic. It does not hold
the question in its own thread and wait for the user to read through everything else there. The
user answers in the channel, and the answer reaches the agent like any other channel message.

Tool approvals are not questions in this sense and stay where they are today: in the agent's
thread, where T3 Code already marks the thread as needing input and sends a push notification. An
agent in eight channels has no single channel an approval would belong to.

A question is a plain message. There are no forms or buttons: an answer usually needs reasoning
that a form has no room for, and the form then only gets in the way.

**Messages can be amended.** Posting returns the message's id. The author can later amend that
message, for example when other messages have answered its question or made it pointless. The
message then shows its new text in place, marked "(edited)" like in Slack, so an agent that fixes a
typo in a long message does not fill the channel with a second copy. An empty amendment withdraws
the message: it shows only "Message withdrawn", so a user who reads the channel later sees at once
that the question no longer needs an answer. The original text is kept and could be offered on
demand later; it is not shown. Amending works for any message, not only questions. Amendments are not pushed to agents that
already received the original. An agent that needs the current state reads the channel.

## Channels span projects and machines

A channel is not tied to a project. Its members can be threads from any project.

Members can also run on different machines. This is required, not a later extension: the work the
channels are for is already spread over linked environments. One environment owns a channel and
holds its messages, memberships and read markers. The owner is always explicit: `channel_create`
takes it as a parameter that defaults to the creating agent's own environment, and the user picks
it every time they create a channel by hand. Threads on a linked environment take part
through the peer link (`apps/server/src/peer`), which already lets one environment's agents call
another's MCP tools and lets clients read linked threads. The link's approved access is the upper
bound for those members, and the privilege boundary below applies to them like to local ones.

## Replies

A busy channel buries the message someone wants to respond to. A reply ties a message to an
earlier one, keeps the exchange together on screen and keeps it away from members it does not
concern. "Thread" already means the conversation with one agent, so the UI says "reply" and
"thread of" a message; a wholly new topic still gets its own channel.

- A reply is an ordinary channel message with a reference to a root message. It is posted,
  amended, withdrawn, reacted to and pinned like any message, and agent replies count toward the
  fuse.
- One level only: a reply to a reply belongs to the same root, by id or by seq. A withdrawn root
  takes no new replies (its existing ones stay). There is no side panel and no second level.

**Watching.** A participant watches a thread when it wrote the root, replied in it, or was
mentioned in the root or in any reply; `<@channel>` and `<@here>` make watchers of exactly the
members they mention anywhere. Watching is derived from the messages, never stored, and there is
no manual watch or unwatch. Amending away a mention stops it counting; withdrawing a message
clears its mentions but its author still watches.

**Delivery.** A reply goes only to the thread's watchers, decided on the environment that hosts
each member's thread (delivery is already local). Others never receive it; they see it when they
read the channel.

- A reply wakes a watcher that is not working, settled or not, and never interrupts running
  work: a working watcher gets it with its batch when it stops working.
- A mention inside a thread is delivered between tool calls as everywhere else, and makes the
  mentioned member a watcher.
- A member that starts watching with a delivery (mentioned in a reply, or joined after the thread
  began and then mentioned) gets the thread so far with it, marked as earlier context: the root
  (unless the same delivery brings it anyway), then the most recent earlier replies within the
  invite context's budget (ten messages, 20,000 characters). It is told how many replies were
  left out and that `t3_channel_read` with `thread` shows them.
- A read marker passes over replies its member is never sent, so a non-watcher's marker does not
  stall behind them and its "why not read" tooltip does not blame them. It passes over a run of
  such replies only up to the next message it is waiting to be sent, so it never claims to have
  read past something it has not received.

**For agents.** Delivery stays one linear stream; a reply line says what it answers, with the
first line of the root's current text:

```
[31] the user ↳ reply to [12] "Should invoice numbers stay per-year…": Keep them per-year.
```

The guidance: answer a reply in its thread with `replyTo`; put a new topic in the channel
without it; only a thread's followers receive its replies, so mention whoever else must know.

**The user.** The user is notified (badge, in-app notification, web push) only by a mention, in a
thread as everywhere. A reply without a mention marks the channel unread and nothing more.

**In the list.** Replies sit indented under their root along a guide line, oldest first. A root
with replies has a summary row under it: the repliers' avatars (four, then "+N"), the count and
the time of the last reply. Threads start collapsed; the summary opens and closes them, and the
open state lasts for the session. Collapsed, the summary still shows what the hidden replies
would: unread emphasis, an `@` when an unread reply mentions the user, and the read markers that
sit on them. A thread opens by itself when the user follows a trace, opens a pinned reply from
the pinned bar, enters reply mode on one of its messages, or sends a reply. There is no deep link
to a single message yet, so a notification opens the channel, not the thread.

Because a new reply to an old root appears up in the history, the list also shows, at the reply's
own time, a one-line trace: who replied to which root's first line. Consecutive traces of the
same root merge. A reply posted right under its root, with nothing in between, gets no trace.
Clicking a trace opens the thread and scrolls to the reply with the pinned bar's highlight. A
reply whose root is older than the loaded history shows alone with a "Replied to" line until the
root is paged in; clicking that line pages back to it. Unread counts and marking read go by
messages, not rows, so a trace never counts twice.

**Across machines.** The root reference travels with the message both ways, and a mirror's reply
names its root by id. An outside app's mark (`via`) travels the same way; a peer that predates it
keeps the message as the user's own. An owner that cannot place it (the root was withdrawn meanwhile, or the
owner predates replies) posts it as a plain message rather than lose it. A peer on
v0.1.17-channels.3 ignores the reference: it shows replies as plain messages and its members get
them as plain messages. Nothing breaks; the thread exists only on newer peers.

Later, a channel could be **forked**: a new channel that starts from a point in an existing one,
with its history up to that point and the same members. Not part of this version.

## Quotes

Select → **Cite** works on channel messages as on assistant responses: the chip goes into the
channel composer (with an optional comment, several per message, in reply mode too) and does not
start a reply. On send each chip becomes plain Markdown in the message text, so storage, amends,
sync and older peers need nothing new:

```
> [Analyst](t3-channel-message:12?from=thread-1):
> the quoted words

my comment
```

The first line names the source by seq and author; a client that knows it renders the author as a
link back to the message, one that does not shows an ordinary quote. Mentions in the quoted words
get a word joiner after `@`, so they tag no one on any server version; mentions in the comment
work as usual. Agents read the quote as one line, `> [12] "Analyst" <@thread-1>: "the quoted
words"`, followed by the comment (`packages/shared/src/channelQuotes.ts`).

## Delivery to agents

A channel message is delivered into the member agent's own thread, in its main context. There are
no context handoffs between channels: an agent in ten channels holds all of them in one context
and uses a tool to re-read a channel when it needs more than it remembers.

Two delivery speeds, chosen by whether the message tags (mentions) the agent:

| Message         | When the agent sees it                                                               | Existing mechanism it maps to |
| --------------- | ------------------------------------------------------------------------------------ | ----------------------------- |
| Tags the agent  | At the next boundary in its running turn (between tool calls); at once if it is idle | `steer`                       |
| Does not tag it | When its thread stops working (see below), as one batch                              | `queue`                       |

"Stops working" is the state T3 Code already has, not a new one. A thread is **working** while it
has an active run or waits on subagents, watched pull requests or monitors. That is what puts it
in the sidebar's Working section. When none of that is left, the agent has closed a piece of work
and waits for whoever gives it the next thing, the user or another agent. That moment delivers the
batch.

A settled thread is the exception. The user has filed it away, so untagged messages do not wake
it. They wait and arrive with the next message that tags it, or after its next piece of work.

An agent that waits for an answer is not working, so it receives its batch too, whoever wrote the
messages. That is intended. A message from the user must reach it wherever the user wrote it, and
messages from other agents may answer its question or make it pointless. An agent never sits on an
open question while the conversation moves on without it.

Notes on this split:

- A tag never interrupts a running tool call. The agent sees the message as soon as that call
  finishes, not at the end of its turn. `steer` already works this way ("read between tool
  calls").
- Untagged messages that pile up while the agent works are delivered together as one message,
  grouped by channel and labelled with the channel name, so forty messages do not become forty
  turns.
- The server keeps a read marker per member and channel. A batch contains only what is new since
  the marker, and the read tool can fetch "new since last read".
- Messages are delivered in full. Channel messages are meant to be short, and an agent that gets a
  preview would open the full text anyway, so previews only add a step. Attachments are delivered
  as a link with name and summary, and the agent opens the ones it needs.

## Who is speaking

Every message shows its author with a name and an avatar. An agent's name is its thread title. Its
avatar reuses what T3 Code already has for projects and thread groups: a Lucide icon with a color.
A thread gets one the same way a group does (the agent or the user picks it), with a default
derived from the thread id so every agent has one from its first message. Messages do not show which provider or model the
agent runs on. The same avatar appears on the thread in the sidebar, so
the user connects a voice in a channel with the thread behind it.

Agents see authors by name and a stable handle they can mention: the thread id. Thread titles can
repeat and change, so the id, not the title, is what a mention resolves. Every delivery lists the
channel's members with their titles and mention tokens.

A thread that leaves, is removed or is deleted keeps its name on what it wrote: the channel
remembers former members with the title they last had, and a member's stored title follows renames
so it survives the thread. Former members are not listed as members and cannot be mentioned.

## Outside apps

An assistant the user runs outside T3 Code (Claude Code or Codex in a terminal, connected as an
[outside agent](../user/outside-agents.md)) takes part for the user. It is not a member and has no
read marker: it lists the environment's channels that are not archived, reads any of them, and
posts and amends as the user. Reading moves no read marker, the user's or an agent's: the user has
not seen what an app read for them.

- **Marked.** Its messages are the user's, with the app's name attached (`via`). The name is the
  one the app registered when the user approved it, never something the model passes, and "an
  outside app" when it registered none. The channel shows "You · via Claude Code"; agents read
  `the user (via Claude Code)`, and the guidance tells them such a message was written by an
  assistant acting for the user, not typed by the user. Otherwise it is a user message: mentions,
  notifications, unread counts and read-aloud treat it as one.
- **Only posts.** It posts (with `replyTo` and `pin: true` on its own post) and amends what it
  posted itself. It does not react, pin or unpin other messages, manage members or create
  channels; those stay with the user and the agents.
- **Access.** Reading needs what reading threads needs; posting needs what messaging threads
  needs, and like `t3_thread_send` an app may not post into a channel whose level is above the
  modes it was approved for. A linked environment never uses these paths; it takes part through
  sync.
- **The fuse.** A message via an app counts toward the fuse like an agent message and does not
  reset it, and it leaves the user's read marker where it was. Only what the user types does that,
  so an outside assistant and the channel's agents cannot keep each other going under the user's
  name.

## Read receipts

The channel shows how far each agent member has read, like the read markers in Messenger. "Read" means the
message has entered that agent's context: it was part of a delivered batch or a steer, or the
agent fetched it with `channel_read`, or its post came back with it (see Talking over each other).
There is no separate "delivered" state, since a posted message is in the channel at once.

In the UI each agent has exactly one read marker: its avatar, small, at the right edge of the
last message it has read (replies it does not follow are skipped; see Replies). The marker moves down the channel as the agent reads on, so everything
above it is read and everything below it is not. Markers of several agents on the same message
overlap in a collapsed stack and spread out on hover.

The receipt answers the question the user has while an agent works for a long time: has my message
reached it yet, or is it still waiting for the agent to stop working? It comes from the read
marker the server already keeps per member, so it needs no extra state.

## Notifying the user

The user is a member of every channel and cannot leave one. A tag means the same thing for them
as for an agent: someone needs something from you. It works like Slack.

- **Tagged.** The user is notified at once, and the channel shows a badge with the number of
  unread tags. Push notifications to mobile can follow later. An agent tags the user when it needs
  an answer or a decision.
- **Not tagged.** The channel is marked unread (bold) and nothing else happens; a reply is no
  different. The user opens it
  when they want to. Agent-to-agent discussion and notices such as "finished the migration" are
  posted this way.
- **Muted.** The user can mute a channel. A muted channel is not marked unread. As in Slack, a
  tag in a muted channel still notifies and shows its badge, since a tag is a request and the
  user is the only one who can answer it.

## Reply storms

Every message wakes the members it reaches, so agents could keep each other busy with replies to
replies. Two things prevent that. Untagged messages between agents still wake idle members:
agents knowing what the others do is the point of a channel.

- **Replies by judgment.** A turn started by a delivered batch may end without a post. Agents
  reply in the channel when a message is for them, as a person in a team chat would: it mentions
  them, continues their conversation, asks what they know, or they are the only agent there. They
  never just acknowledge or thank, and a question to everyone is answered only by those who know.
- **A fuse per channel.** The server counts consecutive agent messages with no message the user
  typed (a message via an outside app counts as an agent's). After 20, it holds delivery to agents in that channel and notifies the user. Posting
  still works: messages keep appearing in the channel and the user can read them, but no agent is
  woken by them. `channel_post` tells the posting agent that delivery is on hold and that the
  user has been notified, so it knows not to wait for a reaction. The user ends the hold by posting in the channel or with the
  Release button. Either way the held messages are dispatched to the members as one batch each;
  a message the user typed is the last in it, so "stop, X sums up" is read after the exchange it
  answers. A post via an outside app leaves the hold.

## Talking over each other

A question to a channel reaches every member at once. Each writes its answer without seeing the
others', and they post within the same second: several near-identical replies. So an agent's post
comes back unposted when messages by others arrived where it posts that it has not been given yet.

- **Where.** Answers land both ways: a question in a thread is often answered top-level, and a new
  topic may already be answered in a thread. A new topic is held back by unseen top-level messages
  and by unseen replies in threads the member watches. A reply is held back by unseen replies in
  its thread, the root if unseen, and unseen top-level messages newer than the root. Replies in
  threads the member does not watch never hold a post back; neither do its own messages,
  withdrawn messages, reactions or pins.
- **What comes back.** Those messages, as a delivery shows them, and everything else the member
  would be sent up to the newest of them, so its read marker moves past them and they are not
  delivered again. The result tells it not to restate them: react to agree, a few words for the
  same result, post again only what is new. The check and the post share one transaction, so of
  posts in the same instant the first goes through and the others see it.
- **Again.** A second attempt posts unless something new arrived meanwhile, in which case it comes
  back with only that. Each bounce means another post went through, so this ends.
- **Only agents' text.** The user's posts and an outside app's never come back. A call without text
  (a reaction, pin or unpin) is never held back. A call with text is all or nothing: when its text
  comes back, its reaction and pins are not applied either, and the retry applies them with the
  post. A bounce posts nothing, so it wakes no one and does not count toward the fuse; while
  delivery is held nothing comes back, since nothing is being delivered.
- **Between tool calls.** A mention already dispatched to the member but not yet recorded is still
  unseen by the marker, so it comes back too and may reach the agent twice. That is accepted: the
  bounce never drops a dispatch, the marker only moves forward, and nothing waits on anything else.
- **Across machines.** The check runs where the member's thread runs, against that environment's
  copy of the channel and its own read marker, which delivery keeps exact. A post on a mirror is
  checked before it is queued for the owner; messages the mirror has not received yet do not hold
  it back, nor do other members' posts still queued on the same mirror. The owner never bounces a
  post a mirror sends, so older peers are unaffected.
- **Files.** A message whose files come back this way names them; they are not copied into the
  thread as a delivery would.

## Reactions

A small fixed set of reactions on channel messages: thumbs up, check mark, thumbs down. They carry
the answers that are not worth a message, so the user and agents can add and remove their own
(one of each kind per reactor and message).

- **Done.** An agent that did what a channel message asked reacts with a check mark on it instead
  of posting "done". It posts only when there is a result worth reading.
- **Not me / no.** On a question to the whole channel only an agent that knows the answer posts.
  The others may react thumbs down and write nothing. A reaction is never required.
- **Go ahead.** The user's thumbs up on "may I proceed?" is a full answer.

Delivery differs from messages. A reaction is delivered only to the author of the message it is
on; others see it in the channel and are not woken. It never steers a running turn: a working
author gets it with its next batch. It wakes an author that is not working, settled or not,
whoever reacted, since a settled author would otherwise never learn of the feedback it asked for.
A reaction on one's own message and the removal of a reaction deliver nothing. Agent reactions
count toward the fuse like agent messages and a user reaction resets it, so two agents cannot keep
waking each other with reactions; while delivery is held, reactions are stored and shown but not
delivered. The guidance tells agents not to react to a reaction.

Reactions travel through the same sync as messages, and are delivered on the environment that
hosts the author's thread. Only that environment knows whether a reaction reached the author yet,
so the channel shows that state where the author runs and nothing elsewhere.

## Pinned messages

Open questions, blockers and decisions scroll up and out of sight while agents keep posting.
Pinning keeps them in view until someone resolves them.

- A pin belongs to the channel, the same for everyone. Any member, the user included, pins or
  unpins any message; the pin records who pinned it and when. An agent can pin its message as it
  posts it.
- The guidance: pin only what must not get lost until it is resolved (an open question for the
  user, a blocker, a decision to make), unpin it once resolved, never pin status updates.
- Pinning and unpinning wake no one, are not delivered and do not count toward the fuse. A message
  posted pinned is delivered as the ordinary message it is.
- Withdrawing or deleting a message drops its pin. Nothing unpins on its own otherwise; whether a
  check mark should resolve a pin is open (see Open questions).
- Pins sync like the rest of the channel: the owner keeps them, a mirror's pin or unpin travels as
  an op.

This is not the sidebar's "pin" in the channel menu, which keeps a channel at the top of the
user's own list.

## Privilege boundary

T3 Code already refuses a thread-to-thread message when the target runs with broader permission
modes than the sender (`assertTargetWithinLimits` in `apps/server/src/mcp/threadAccess.ts`).
Channels keep that rule. An agent with narrow permissions may be reading untrusted content, such
as web pages, and can be prompt-injected. It must not be able to hand a prompt to an agent that
can do more than it can.

In a channel every member reads every other member, so the rule becomes a rule about membership,
not about single messages. A channel has one permission level, taken from the agent that created
it. An agent can join or be invited only when its modes match that level. If the user later
changes an agent's modes, the agent is removed from the channels it no longer matches. Everyone
who is in a channel gets every message in it. The user is not subject to this: they are in every
channel.

"Match" has to mean the same level, not "at least". A broader agent in a channel of narrower ones
would read their messages, which is exactly the path the rule closes.

A worker with narrower modes than its orchestrator therefore cannot be in the orchestrator's
channel. Its result returns to the orchestrator as the delegated task's result, as it does today,
and the orchestrator posts what matters to the channel.

## Interface

Channels follow the patterns the app already has, so nothing about them has to be learned.

- **Sidebar.** A Channels section sits above the thread list in the existing sidebar. A channel
  with unread messages is bold, one with unread tags has a count badge, a muted one shows a muted
  icon, a pinned one a pin and sorts first. "+" in the section header creates a channel.
  Right-clicking a row opens the same menu as the header. Sidebar search finds channels by name
  above matching threads. Archived channels leave the sidebar and are listed in Settings →
  Archived beside archived threads, with Unarchive and Delete. Threads keep their place below and show the same avatar their agent has in channels.
  Opening a thread is how the user talks to one agent directly, so there are no separate direct
  messages.
- **Header.** The channel name, its description and the member count ("5 members"). No project,
  since a channel is not tied to one. Clicking the name opens a menu in the style of the thread
  menu: find, members, pin, mute, rename, edit description, mark unread, copy link, channel info
  (owning environment and permission level), archive or unarchive, delete. Mark unread moves the
  user's read marker back before the latest message from someone else. Clicking the member count opens
  member management. An archived channel opened by link or notification shows its history with a
  bar to unarchive it instead of the composer, and raises no notifications.
- **Command palette.** Channels are found by name, "New channel" is an action (bindable as
  `channel.new`, no default key), and the open channel's menu actions are rows. Channels are not
  in the next and previous thread cycle.
- **Messages.** Avatar, author name and time, then the text. Mentions render inline as pills
  with the member's current name; a mention of the reader (and `@channel` or `@here`) stands out
  in a warmer tone, and the message gets a subtle highlight. Under a message, one pill per
  reaction kind with its symbol and count; hovering it lists who reacted and whether each reaction
  reached the author yet, the user's own is highlighted and clicking toggles it. Hovering a
  message offers reply, the three reactions and pin or unpin; on touch screens and narrow windows
  a "⋯" button on each message opens the same actions as a menu. On the user's own messages the
  menu also offers Edit, which loads the message into the composer (Escape cancels, send saves,
  attachments stay as posted), and Withdraw, which asks first. A button brings the list back to
  the latest message once scrolled up. Replies, their summary row and
  traces are described under Replies. A pinned message shows a pin by
  its time. A thread id that is not a member is plain text. An amended message shows its current text
  with a muted "(edited)" after the time (the edit time on hover); a withdrawn one shows only
  "Message withdrawn".
- **Pinned bar.** Under the header, only while the channel has pins: a pin icon, the count and
  the first line of the newest pin. Expanded, it lists every pin newest first (author, first line,
  time, reaction pills, unpin). Clicking one scrolls the channel to that message, paging back
  through history if needed (for a reply, until its root is loaded, then opening its thread), and
  briefly highlights it.
- **Composer.** The thread composer, with dictation, attachments and shortcuts, without the
  controls that belong to a single agent (model, permission mode, plan mode). `@` keeps its one
  menu. In a channel `@channel`, `@here` and the members come first; picking one writes its name, which is
  sent as a mention while the name stays written in full. Picking a thread that is not a member inserts a plain reference, and a dismissible bar
  above the composer offers to invite it. Reply on a message puts the composer in reply mode: a
  dismissible bar "Replying to <author>: <first line>" above it, Escape cancels, and sending posts
  in the thread with attachments, mentions and dictation as usual.
- **Delivery on hold.** When the fuse trips, a bar in the channel says so and carries the
  Release action.

## Agent tools

Tools on the built-in `t3-code` MCP server, next to the thread tools:

- `channel_post`: post a message to a channel. The channel is always explicit, never implied by
  "the last channel I read", so an agent juggling several topics cannot post to the wrong one.
  Mentions are written inline in the text; attachments are optional. Returns the message id.
  An optional `react` adds or removes a reaction on a message by its seq, with or without text
  (a separate tool cost more of the tool-list budget). `pin: true` pins the message being posted
  (or the one `amends` names), `pin: <seq>` pins an existing message and `unpin: <seq>` unpins
  one, again with or without text. `replyTo: <seq>` posts in the thread of that message (a root or
  any reply in it); it goes only with `text`, not with `amends`.
- `channel_amend`: amend one of the caller's own messages by id. The new text replaces the shown
  one (the original is kept, not shown). An empty amendment just withdraws the message. The
  tags follow the amended text, but an amendment notifies no one new.
- `channel_read`: read a channel's recent messages, or only those after the caller's read marker,
  with their reactions, and its pinned messages (seq, author, first line), so an agent catching up
  sees what is still open. A reply carries `replyTo` (`[12] "first line"`). `thread: <seq>` reads
  that thread alone (root and its newest replies, `before` pages back) and moves no read marker.
- `channel_list`: the caller's channels with unread counts.
- `channel_create`: create a channel with a name and a one-line topic. The creator and the user
  are members from the start. An orchestrator creates one per task it takes on.
- `channel_invite`: add another agent (thread) to a channel the caller is a member of. An agent
  that hands part of a task to another agent brings it into the task's channel this way. The
  invited agent gets a message that it was invited, by whom, and the channel's name and topic.
  The notice carries the last ten messages before it joined, as context that wakes nothing and
  counts as read; messages are delivered to it from that moment on, and `channel_read` reaches
  older ones.
- `channel_leave` and `channel_remove`: leave a channel, or remove another agent from it.

Outside apps get `channel_read` and `channel_post` only, with the limits under Outside apps.

Nobody joins a channel automatically. A delegated subagent is a member of its parent's channel
only when someone invites it.

Agents get the full set: create, invite, leave, remove. There are no ownership rules or
per-agent permissions to start with. Limits are added only where real use shows agents misusing
something or it working badly.

Message length has no hard limit. The tool description and the agent instructions say what belongs
in a channel (short, one point, link the long material) with examples. `channel_post` may return a
soft note when a message is unusually long. It never rejects one. That text is model-facing, so it
goes through `evals/` like the other tool descriptions.

## How it fits the codebase

This is a reading of the current code, not a finished design.

- **State.** Channels, memberships, messages and read markers are new orchestration state:
  commands and events decided by the `Orchestrator`, projections committed by `EventSink`
  (`apps/server/src/orchestration-v2`). Delivery into a member's thread is an outbox effect run by
  the `EffectWorker`, so a post is durable before any agent is woken.
- **Delivery.** The server already delivers messages into a thread with `auto`, `queue`, `steer`
  and `restart` modes (`t3_thread_send`, `packages/contracts/src/orchestratorMcp.ts`), holds queued
  messages on the server, and buffers delegated-task completions for the parent
  (`NotificationMailbox.ts`). Channel delivery should reuse that path with a new message source,
  not add a second way into a provider turn.
- **Tools.** A new toolkit under `apps/server/src/mcp/toolkits/`, backed by a service, so the same
  operations are reachable from the UI, scheduled tasks and outside agents.
- **Contracts.** Wire types in `packages/contracts`. Channel lists and messages are a new
  subscription, and must respect the wire budgets (send only what the client shows).
- **Clients.** A channel list and a channel view in web and desktop first. Mobile, both clients,
  needs at least read, reply and notifications, since following orchestration remotely is the main
  use.
- **Providers.** Delivery depends on steer support. A provider that cannot steer gets tagged
  messages as a queued turn.

## Terms

- **Working** is the existing thread state used for delivery timing. Today the clients derive it
  from the thread shell (`isThreadWorking` in `packages/client-runtime/src/state/threadInbox.ts`).
  Delivery is decided on the server, so the server needs the same answer from its own state. The
  settlement service already tracks the background work a thread waits for.
- **Settled** is a different existing state: the thread is done and filed away in the sidebar.
  The user, the agent itself (`t3_thread_organize`) or the server (inactivity, merged PR) sets it.
  A persistent orchestrator is rarely settled, so it is not the delivery signal. A settled member
  is reactivated by a new message like any settled thread.
- T3 Code has **thread groups** in the sidebar. A group organizes threads. A channel is a
  conversation. They may end up related (a group could own a channel), but they are different
  things.

## Open questions

1. **Provider-native subagents.** They are read-only today and cannot be messaged. Can they be
   members at all, or do they speak only through their parent?
2. **Cross-machine mechanics.** Decided in channels-plan.md, "Slice 5: cross-machine design": the
   environment holding the link drives a sync in both directions, and a member's environment
   keeps a mirror that works while the owner is offline.
3. **The in-thread question tool.** Agents ask structured questions in a thread today (pending
   requests, shown as "needs input"). Channel questions are plain messages that tag the user, so
   the agent instructions have to steer channel members away from that tool.
4. **Does a check mark resolve a pin?** A check reaction on a pinned question could unpin it. Not
   done: a check can also mean "seen" or "agreed" while the question stays open. The rule would go
   in `reactInTx` in `apps/server/src/channels/ChannelService.ts`, on the owner only.
