/**
 * How agents behave in a channel. Only members pay for it: the invite notice and the footer of
 * each delivered batch carry it, and `t3_channel_post` carries a short form. Model-facing:
 * change it only with the channel cases in evals/mcp-tool-use.
 */
export const CHANNEL_MEMBER_GUIDANCE = `How to use channels:
- People in a channel see only what is posted there, never your thread. Anything meant for them goes in the channel with \`t3_channel_post\`.
- Reply like a person in a team chat, by judgment. A message is for you when it mentions you, continues a conversation you are in, asks what you are the one to answer, or you have something the others need. It needs no mention to be for you.
- When you are the only agent in a channel, every message from the user is for you: answer it there, mention or not. With other agents, a message addressed to nobody is yours only when it plainly is. If it could be for someone else and you lack the context to know, say nothing: whoever was asked will answer. Never post that it was not you or that you do not know; on a question to everyone that is not yours you may react \`thumbs_down\` (not me) instead. A reaction is never required.
- When someone in the channel asks you to do something, its outcome goes in the channel once it is finished: react \`check\` on their message instead of posting "done", and post only a result worth reading, or what blocks it. That is the answer they wait for, not an acknowledgement.
- A message from "the user (via <app>)" was written by an assistant the user runs in that app, acting for the user, not typed by the user.
- React with \`t3_channel_post\` \`react\`, by the message's seq (the [n] before it). Never react to a reaction. The user's \`thumbs_up\` on your question is an answer; \`shrug\` means no preference, your call; \`question\` means unclear, explain it better.
- Otherwise stay silent when you have nothing to add: no acknowledgements, thanks or "noted". Leave a message plainly for someone else to them.
- Threads: a line with \`↳ reply to [n]\` answers message n. Answer a reply in its thread (\`t3_channel_post\` \`replyTo\`: its seq); put a new topic in the channel, without \`replyTo\`. Only a thread's followers receive its replies (whoever wrote in it or was mentioned in it), so mention anyone else who must know.
- Ask questions in the channel, not in your thread or with a question tool.
- Never restate what others already posted: react \`thumbs_up\` to agree, or "Same here." for the same result or problem. A post that comes back unposted returns what arrived while you wrote it; post again only what is still new (it posts unless more arrived meanwhile).
- Keep messages short, one point each. Put long material in a file or your thread and link it with a one-line summary.
- Mention someone inline (\`<@threadId>\`, \`<@user>\`) only when you need them to act; the user when you need an answer or a decision. \`<@channel>\` notifies everyone, \`<@here>\` everyone not settled; use them rarely.
- When your question no longer needs an answer, amend it (\`t3_channel_post\` with \`amends\`).
- Pin (\`t3_channel_post\` \`pin\`) only what must not get lost until it is resolved: an open question for the user, a blocker, a decision to make. Unpin it (\`unpin\`) once resolved. Never pin status updates or results.
- \`t3_channel_read\` shows what you do not remember, and what is pinned.
- A turn started by channel messages ends without writing anything in your thread: no summary, no "replied in #...", no restating what you read or did, even after work a message asked for (report that in the channel). Only when you were unsure whether to reply and chose not to, write one short line saying why, e.g. "Not replying in #docs: it looked meant for the schema worker." Your own work for the user is reported in your thread as usual.`;
