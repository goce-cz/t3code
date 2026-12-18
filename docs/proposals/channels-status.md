# Channels: working status

Handoff note for whoever continues this work (written 2026-12-18). The feature is described in
[channels.md](./channels.md); technical decisions and the cross-machine design are in
[channels-plan.md](./channels-plan.md). This file only says where things stand.

## Where the code is

- Fork `goce-cz/t3code`, branch `channels`, checkout `~/g/t3code`. `origin` is the fork,
  `upstream` is `pingdotgg/t3code`. Everything described as done below is pushed.
- Needs Node 26.14.0 (`nvm use 26.14.0`; the default on this Mac is 24). `pnpm` 12.26.0 is
  installed into that Node. `vp` is not global: `pnpm exec vp ...`.
- Checks: `pnpm exec vp run check <paths>`, `pnpm run knip:check`,
  `pnpm exec vp test run <files>` from the owning package. Playwright Chromium is installed.
- Work that would restart the dev server while someone tests goes into a sibling worktree
  (`git worktree add ../t3code-<name> -b <branch>`, then `pnpm install --frozen-lockfile` there,
  about 35 s), is merged into `channels` when green, and the worktree is removed.

## Trying it

- Dev instance: `pnpm exec vp run dev` in `~/g/t3code`. Web on `http://127.0.0.1:5733`, server on
  13773, data in `~/.t3/dev` (never `~/.t3/userdata`, the live install). Channel data is in
  `~/.t3/dev/channels.sqlite`; reading it with `sqlite3 -readonly` is the quickest way to see what
  was delivered to whom.
- A pairing link for another browser:
  `env -u T3CODE_HOME VITE_DEV_SERVER_URL=http://127.0.0.1:5733 node apps/server/src/bin.ts pair --ttl 30m`.
  Without `VITE_DEV_SERVER_URL` the CLI targets the live install.
- Current test setup in the dev instance: channel `team-playground`, threads "Coordinator"
  (Sonnet) and "Researcher" (Opus), both read-only by instruction.
- Test agent behavior on Sonnet and Opus. Codex only for one short check, after asking: the
  owner's Codex plan is small.

## Done and seen working in the dev instance

Channel state in its own `channels.sqlite`; client RPC; agent tools (`t3_channel_create`, `post`
with `amends` and `react`, `read`, `members`); delivery (mentions at once, the rest when the thread
stops working, settled threads only on a mention); the fuse; web UI (sidebar section, channel
page, title menu, members dialog, read markers with tooltips, Markdown, mention pills, rich
composer with mention chips, `@channel`, `@here`); agent threads and channels in the right panel;
the "Channel messages" card in a thread's timeline; reactions (picker, pills, the user's own
reaction waking the author).

## Done, tests pass, not seen working

- Cross-machine channels (`ChannelSync`): never run between two real linked servers. Next step is
  two dev instances on this Mac linked at full access, then a channel with a member on each.
- The fuse tripping after 20 agent messages, and its release.
- An agent amending its own message; an agent reacting instead of posting "done".
- Removal of a member when its permission mode changes.
- The invite bar for a non-member thread; a channel opened in the right panel from the sidebar.
- Reaction tooltip and removing a reaction by clicking the pill.
- Pending posts on a mirrored channel.
- The eval cases in `evals/mcp-tool-use/cases/channels.ndjson` are written and have never been
  run (they call paid models).

## In progress

A subagent works in the worktree `~/g/t3code-fix`, branch `channels-former-members`:

- Removed members keep their real names on old messages, mentions and reactions (today they turn
  into "Former member").
- A renamed thread shows its new title everywhere in the channel without a reload.
- Reaction tooltip lists only names, and marks for each whether that reaction has reached the
  message's author yet.

When it reports: review, merge into `channels`, check in the dev instance, push, remove the
worktree.

## Not built

- Agent avatar on sidebar thread rows: needs a new token in the configurable row layout
  (`packages/client-runtime/src/threadRowLayout.ts`), not a hard-coded icon.
- Attachments on channel messages.
- Forking a channel.
- Mobile: no channels UI; `i18n:check` fails on the mobile catalogs because the channel strings
  were never generated there. All new strings are English only.
- Command palette entries and keybindings for channels.

## Known rough edges

- Agents still sometimes write a closing line in their own thread after a channel message, and
  sometimes answer a question that was not theirs. Both are model behavior steered by
  `CHANNEL_MEMBER_GUIDANCE` (`apps/server/src/channels/channelGuidance.ts`); the standard thread
  rendering is deliberately left untouched.
- Archived channels cannot be listed or restored from the UI.
- Two agents receive an untagged message at the same moment, so both may answer before seeing the
  other's reply.

## Before using it on the work computer

- The main database is not migrated by this fork, so an upstream build can still open it. Channel
  data lives only in `channels.sqlite` beside it and is lost on going back to upstream.
- Contract additions on thread messages (`channelDelivery`) are optional fields; an upstream
  build ignores them. This was reasoned from the schemas, not tested by switching builds.
- A desktop build for another Mac: `pnpm dist:desktop:dmg:arm64` (not run yet).
