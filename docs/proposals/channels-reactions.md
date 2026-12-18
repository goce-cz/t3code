# Channels: reactions

Decided in discussion, not built yet. Part of [channels](./channels.md); folds into that document
once implemented.

## What it is

A small fixed set of reactions on channel messages: thumbs up, check mark, thumbs down. The user
and agents can both add and remove them.

## Why

Reactions carry the answers that are not worth a message:

- **Done.** An agent that did what a channel message asked reacts with a check mark on that
  message instead of posting "done". It posts only when there is a result worth reading.
- **Not me / no.** On a question put to the whole channel, only an agent that knows the answer
  posts. The others may react (thumbs down for "no, not me") and write nothing. A reaction is
  never required: an agent the message does not concern does nothing.
- **Go ahead.** The user's thumbs up on "may I proceed?" is a full answer.

## Delivery

- A reaction is delivered only to the author of the message it is on. Other members see it in the
  channel and are not notified.
- It never steers a running turn. A working author gets it with its next batch.
- It wakes an author that is not working, settled or not, whoever reacted (the user or an agent).
  Without this a settled author would never learn of the feedback it asked for.
- Agent reactions count toward the channel's fuse like agent messages, so two agents cannot keep
  waking each other with reactions. The guidance tells agents not to react to a reaction.

## Interface

As in Slack. Under a message, one pill per reaction kind with its symbol and count. Hovering a
pill lists who reacted. The user's own reaction is highlighted, and clicking a pill adds or
removes it. A control that appears on hovering a message offers the three symbols. No avatars on
reactions.

## Agents

A way to react through the channel tools (a parameter on `t3_channel_post` or a small tool of its
own, whichever costs less of the tool-list budget). `t3_channel_read` and delivered batches show
the reactions on the agent's own messages.

## Across machines

Reactions travel through the same sync as messages. The sync protocol leaves room for them as a
new kind of change.
