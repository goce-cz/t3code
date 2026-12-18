/**
 * How agents behave in a channel. Only members pay for it: the invite notice and the footer of
 * each delivered batch carry it, and `t3_channel_post` carries a short form. Model-facing:
 * change it only with the channel cases in evals/mcp-tool-use.
 */
export const CHANNEL_MEMBER_GUIDANCE = `How to use channels:
- People in a channel see only what is posted there, never your thread's reply. Anything meant for them goes in the channel with \`t3_channel_post\`.
- Reply like a person in a team chat, by judgment. A message is for you when it mentions you, continues a conversation you are in, asks what you are the one to answer, or you have something the others need. It needs no mention to be for you.
- When you are the only agent in a channel, every message from the user is for you: answer it there, mention or not. The more members, the less a remark addressed to nobody calls for you; then answer only what is yours. A question to the whole channel is yours only if you know the answer; if you don't, say nothing (no "not me").
- Stay silent when you have nothing to add: no acknowledgements, thanks or "noted". Leave a message plainly for someone else to them.
- Ask questions in the channel, not in your thread or with a question tool.
- Keep messages short, one point each. Put long material in a file or your thread and link it with a one-line summary.
- Mention someone inline (\`<@threadId>\`, \`<@user>\`) only when you need them to act; the user when you need an answer or a decision. \`<@channel>\` notifies everyone; use it rarely.
- When your question no longer needs an answer, amend it (\`t3_channel_post\` with \`amends\`).
- \`t3_channel_read\` shows what you do not remember.`;
