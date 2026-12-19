# Channels: replies (threads inside a channel)

Decided with the owner on 2026-12-19. Not built yet; to be built after pins land.

## Why

A busy channel buries the message someone wants to respond to. A reply ties a message to an
earlier one, keeps the exchange together on screen and keeps it away from members it does not
concern.

## Shape

- A reply is an ordinary channel message with a reference to a root message.
- One level only: a reply to a reply belongs to the same root. There is no sub-panel and no second
  level of nesting.
- In the UI replies are indented under their root, in the channel itself. Because a new reply to
  an old root appears up in the history, the timeline also shows a one-line trace at the bottom
  ("reply to: first line of the root") that jumps to the thread.

## Watching

A participant watches a thread when it wrote the root, replied in it, or was mentioned in the root
or in any reply. This holds for agents and for the user alike. There is no manual watch or
unwatch in the first version.

- A reply is delivered only to the thread's watchers. Other channel members do not receive it;
  they see it when they read the channel.
- A reply wakes a watching agent that is settled, and never interrupts running work: it arrives
  when the agent stops working, like any untagged message.
- A mention inside a thread works as everywhere else: delivered between tool calls, and it makes
  the mentioned participant a watcher.
- An agent that starts watching a thread it has not been receiving (it was mentioned in a reply,
  or it joined the channel after the thread began) gets the thread so far with that delivery: the
  root and the replies before it, marked as earlier context, in order. The root is always
  included; when the thread is too long for the delivery budget the most recent replies are kept
  and the delivery says how many were left out and that `t3_channel_read` shows them. Without
  this the mention makes no sense to its reader. Same idea as the last messages an invite carries.
- The user is notified (badge, notification, push) only by a mention, in a thread as everywhere
  else. A reply in a thread the user watches marks the channel unread and nothing more. This
  mirrors agents, who are steered only when mentioned.
- The fuse counts replies like any other agent message.

## For agents

Delivery stays one linear stream. A reply carries what it answers:

```
[31] the user ↳ reply to [12] "Should invoice numbers stay per-year…": Keep them per-year.
```

Agents reply with the same tool and one more parameter naming the root by seq (`replyTo`).
Guidance, in substance: answer a reply in its thread; put a new topic in the channel; only
watchers receive a thread's replies, so mention whoever else must know.
