# Channels: working status

Handoff note for whoever continues this work (written 2026-12-18). The feature is described in
[channels.md](./channels.md); technical decisions and the cross-machine design are in
[channels-plan.md](./channels-plan.md). This file only says where things stand.

## Where the code is

- Fork `goce-cz/t3code`, branch `channels`, checkout `~/g/t3code`. `origin` is the fork,
  `upstream` is `pingdotgg/t3code`. Everything described as done below is pushed.
- Needs Node 26.15.1 (`nvm use 26.15.1`; the default on this Mac is 24). `pnpm` 12.26.0 is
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

- Cross-machine channels (`ChannelSync`): run live on 2026-12-18 between the dev instance (owner,
  holds the link, full access) and the released Linux ARM server in an `ubuntu:22.04` container.
  Seen working: first exchange about a minute after linking, an agent inviting a thread of the
  other environment (`t3_channel_members` with `environment`), the invite delivered there, the
  remote read marker coming back, the mirrored channel with its history in the other server's UI,
  and a user post from that UI getting its seq from the owner. Not tried: the member side holding
  the link, a link below full access, link loss, reactions and amends across machines, a real
  agent posting from the mirror. Known gap: the web UI offers only threads of environments the
  client is connected to, so a remote thread is invited by an agent or after pairing with both.
- The fuse tripping after 20 agent messages, and its release.
- An agent amending its own message; an agent reacting instead of posting "done".
- Removal of a member when its permission mode changes.
- The invite bar for a non-member thread; a channel opened in the right panel from the sidebar.
- Reaction tooltip and removing a reaction by clicking the pill.
- Pending posts on a mirrored channel.
- Pinned messages: `channel_pins` (schema step 8), `pin`/`unpin` on `t3_channel_post`, `pinned`
  in `t3_channel_read`, the guidance lines, sync (both link directions and a peer on
  `v0.1.17-channels.3` in either role), no delivery or fuse effect, withdrawal dropping the pin.
  The web side (pin in the message header, pin/unpin in the hover bar, the "⋯" actions menu on
  touch and narrow windows, the pinned bar with scroll-to-message) is type-checked only; nothing
  of it was run in a browser. The two pin eval cases have not been run.
- Attachments on channel messages (paste, drop, attach button, rendering, delivery to agents as
  thread-owned copies) and `@` file references from members' projects. Server delivery and sync
  are tested; the web side is type-checked only.
- Attachment bytes between linked environments, inside the channel sync exchange (see the plan's
  "Cross-machine" under attachments). Tested in `ChannelSync.test.ts` for both link directions,
  files from either side, a relay through the owner to a second mirror, a file over one
  exchange's budget, a lost and replayed exchange, a corrupt piece, a peer on
  `v0.1.17-channels.2` in either role, deletion, and delivery waiting for a late file.
  Run live on 2026-12-18 between the dev instance and a Linux ARM build of `7e6cc33d70` in Docker
  (owner holds the link): a small image posted on each side arrived on the other, rendered in its
  UI and reached its agent (a real Claude agent read the image posted on Linux). Not tried live: a
  file larger than one exchange, the member side holding the link, a lost exchange, an older peer,
  timing over a real tunnel. A message synced by a build older than attachments is not resent, so
  its files never arrive.
- Replies (branch `channels-replies`, built 2026-12-19; see channels.md, "Replies"): schema step 9
  (`reply_to`, `reply_to_seq`), `replyTo` on `t3_channel_post`, `thread` on `t3_channel_read`,
  watcher-only delivery with the thread so far for a new watcher, markers passing over unfollowed
  replies, sync with the root reference (both link directions, a `v0.1.17-channels.3` peer in
  either role), web push only on a mention. The web side (collapsible threads, summary row,
  trace, reply action and composer reply mode) has one browser test (collapse, expand, opening
  from the trace at 375px) and was otherwise type-checked only; nothing of it was run against a
  live server, and the side panel was not looked at. The two reply eval cases have not been run.
- The eval cases in `evals/mcp-tool-use/cases/channels.ndjson` are written and have never been
  run (they call paid models).

## In progress

Nothing. The last merged piece (`channels-former-members`) keeps the real names of members that
left, updates renamed threads live, and makes the reaction tooltip list names with a delivered
mark. Seen live: names on old messages and mentions after a removal, the "Left the channel" list
with "Invite again", and the tooltip. A member removed before that merge has no stored name until
it joins and leaves once more. Not seen live: live rename, the not-yet-delivered clock.

## Not built

- Agent avatar on sidebar thread rows: needs a new token in the configurable row layout
  (`packages/client-runtime/src/threadRowLayout.ts`), not a hard-coded icon.
- Forking a channel.
- A link to a single message, so a notification of a mention in a thread could open that thread.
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
- The unread counts `t3_channel_read` lists for an agent still count replies it does not follow;
  its read marker passes over them only once something is delivered to it or it reads.

## Before using it on the work computer

- The main database is not migrated by this fork, so an upstream build can still open it. Channel
  data lives only in `channels.sqlite` beside it and is lost on going back to upstream.
- Contract additions on thread messages (`channelDelivery`) are optional fields; an upstream
  build ignores them. This was reasoned from the schemas, not tested by switching builds.
- A desktop build for another Mac: `pnpm dist:desktop:dmg:arm64` (not run yet).

## Releases of the fork

Built locally, published as GitHub releases on `goce-cz/t3code`. Latest: `v0.1.18-channels.3`, built from `cf620c6683` (Option or Command while selecting diff lines opens or dictates the review comment; a diff's file opens from its right-click menu, at a line from a line number, also in a pull request's diff), installed on the dev Mac, the first packaged run on the 0.1.18 base (main DB migrated to 190; a copy of the data from before is at `~/.t3/userdata-backup-channels.9`). Before it: `v0.1.18-channels.2`, built from `70d0ab59d2` (Option or Command held while selecting cites with the comment box open, Command also starts dictation; published, not yet installed anywhere); before it `v0.1.18-channels.1`, built from `e8ddc7acb9` (the fork squashed onto upstream main of 2026-12-29 as one commit, old history on `channels-pre-rebase`; GitHub compare links open the range in the diff panel; published, not yet installed anywhere); before it `v0.1.17-channels.9`, built from `f77f2e341a` (shrug and question mark reactions, coloured reactions, one reaction picker in the message bar); before it `v0.1.17-channels.8`, built from `18d071ee79` (stable local signing of the Mac build, long-press tooltips on touch); before it `v0.1.17-channels.7`, built from `4d6fe639e1` (Cite in channels, UI parity with threads from the consistency audit, edit and withdraw own messages); before it `v0.1.17-channels.6`, built from `a71f55672c` (post check against talking over each other, a typed message releases a hold, outside agents and `t3 channel`); before it `v0.1.17-channels.5`, built from `dd745d0392` (read aloud in channels, staged member changes, tools take a seq as a string and a channel by name); before it `v0.1.17-channels.4`, built from `545874ba75` (replies with watching, pins, edited marker, direct pairing links); before it `v0.1.17-channels.3`, built from `54f2eccda1` (attachment files across machines, avatar status badges, sidebar avatars, web push); `v0.1.17-channels.2` was built from `322cbdcf06` (attachments, file references, foldable Threads section); `v0.1.17-channels.1` was built from `24244e1db5`. If `gh release create` fails on an asset upload, create the release with `--draft`, add the files with `gh release upload`, then publish with `gh release edit --draft=false`.

- Desktop: `T3-Code-<V>-arm64.dmg`. Signed with a self-signed certificate kept on the build Mac in `~/.t3code-signing/` (from channels.8; earlier builds were ad-hoc signed), so every build has the same designated requirement and the keychain asks once instead of per build. Losing that directory means a new certificate and one more keychain prompt. Gatekeeper does not trust it; another Mac needs no certificate installed, only the usual "Open Anyway". Not notarized, no update feed, same bundle id as the official app (`com.t3tools.t3code`), so it replaces it and uses the same `~/.t3/userdata`.
- SSH hosts: the desktop app makes the host download `t3-<V>-linux-arm64.tar.gz` and `SHA256SUMS` from the fork's release `v<V>` (`CLI_RELEASE_REPOSITORY` in `packages/shared/src/cliRelease.ts`). Checked by an anonymous download and checksum match; not yet tried on a real host.

How to cut the next one, in a worktree of `channels` (needs Rust via `. ~/.cargo/env`, Node 26.15.1, Docker):

1. `pnpm install --frozen-lockfile`, then `node scripts/update-release-package-versions.ts <V>` (do not commit the bump).
2. DMG: `sh scripts/build-fork-mac-dmg.sh <V>`. It signs with the certificate in `~/.t3code-signing/` and puts that keychain on the search list only for the build.
3. Linux ARM archive: `docker run --rm -v "$PWD":/src:ro -v <out>:/out ubuntu:22.04 bash /src/scripts/build-fork-linux-cli.sh <V>`. It builds the checked-out commit, not uncommitted changes, and ends with the archive smoke test.
4. `shasum -a 256 <archive> <dmg> > SHA256SUMS`, then `gh release create v<V> -R goce-cz/t3code --target <full sha> --draft`, upload the three files, then `gh release edit --draft=false`.

The version must be the same in the DMG and the archive: the host downloads the archive named after the app's version.

## Remote access and phone (direction, decided 2026-12-18)

- Phone client is the web UI as an installed PWA with web push sent by the T3 Code server itself;
  no relay. The React Native apps have no channels UI and are not planned for the fork.
- Web push (branch `channels-web-push`, built 2026-12-18): the server sends RFC 8030/8291/8292
  web push itself (`apps/server/src/webPush/`, no new dependency). VAPID key in the secret store
  (`web-push-vapid-key`), subscriptions in `web-push.sqlite` beside the main database (no main
  migration). It pushes what the relay treats as needing attention (wait for approval or input,
  finished or failed run) and agent messages that tag the user, muted channels included. Settings
  → General → "Notifications on this device"; worker in `apps/web/public/sw.js` with no fetch
  handler. A device subscribes only on the environment serving the page. Tests cover the RFC 8291
  vector, the VAPID JWT, subscribe/unsubscribe/prune on 410 and both triggers against a local
  fake push service. Not tried in a real browser or on a phone yet.
- For now the owner tests over their own Tailscale (Tailscale HTTPS, pairing by QR).
- For work, with colleagues: try Cloudflare Tunnel in front of each person's server with Cloudflare
  Access signing in through Google Workspace, one hostname and one per-email policy per person.
  A generic TCP tunnel is not acceptable there, and access must be scoped per user. Nothing built
  or tried yet. To check first: the installed PWA and the WebSocket behind Access, and whether IT
  allows `cloudflared`.
- Fallbacks, in order: self-host `infra/relay` (full Connect; also Cloudflare tunnels), then a
  purpose-built gateway (new security-critical code in the data path; last resort).
- Fork builds have T3 Connect off: no `.env` at build time. `cp .env.example .env` would point a
  build at the upstream production relay; not done.

## Seen live on 2026-12-19 (dev instance, real Claude agents)

- Replies: an untagged reply to an agent's message reached only that thread's follower and was
  answered with `replyTo`; summary row, indented replies, reply mode bar and the timeline trace
  render. Pins: pin from the hover bar, pinned bar, jump and highlight, unpin. Invite bar and the
  "Not in this channel" section of the mention menu.
- Known: a long-lived agent thread that loaded the channel tools before `replyTo` and `pin`
  existed answered a threaded question outside the thread, saying its post tool has no reply
  option. Likely the tool schema it loaded earlier in its conversation; a fresh thread used
  `replyTo` correctly. Not confirmed. Candidate fix: one guidance line saying a parameter named in
  the guide is valid even when an earlier loaded schema lacks it.
- Not tried live: a mention inside a thread for a non-follower (thread so far), replies and pins
  across machines, the touch menu, an amended message's "(edited)" rendering.
