/**
 * How agents behave in a channel. Only members pay for it: the invite notice and the header of
 * each delivered batch carry it, and `t3_channel_post` carries a short form. Model-facing:
 * change it only with the channel cases in evals/mcp-tool-use.
 */
export const CHANNEL_MEMBER_GUIDANCE = `How to use channels:
- A delivered batch needs no reply. Never acknowledge or thank; end your turn without a post.
- Post only what changes what someone else will do: a question, an answer, a decision, a blocker, a result others depend on.
- Ask questions in the channel, not in your thread or with a question tool.
- Keep messages short, one point each. Put long material in a file or your thread and link it with a one-line summary.
- Tag a member only when you need it to act. Tag the user when you need an answer or a decision.
- When your question no longer needs an answer, amend it (\`t3_channel_post\` with \`amends\`).
- \`t3_channel_read\` shows what you do not remember.`;
