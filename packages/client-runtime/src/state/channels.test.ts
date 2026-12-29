import {
  ChannelId,
  ChannelMessageId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChannelMember, ChannelMessage, ChannelShell } from "@t3tools/contracts/channel";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  channelInviteCandidates,
  channelInvitePrompt,
  channelMentionQuery,
  channelDraftFromMessage,
  channelDraftMessage,
  channelMentionChip,
  channelMemberTitle,
  channelMessageDisplay,
  channelMessagePreview,
  EMPTY_CHANNEL_DRAFT_MENTIONS,
  inviteChannelReference,
  withChannelMentionChip,
  channelReadMarkers,
  channelReaderStanding,
  channelTimeline,
  channelListAttention,
  channelShowsUnread,
  mergeChannelMessages,
  newChannelTags,
  planChannelMarkRead,
  reduceChannelList,
  reduceChannelStream,
  searchSidebarChannels,
  sidebarChannels,
  splitChannelMentions,
  withLegacyTagMentions,
  type ChannelViewState,
} from "./channels.ts";
import { makeThreadOpenLedger } from "./threadSearch.ts";

const environmentId = EnvironmentId.make("environment-1");
const channelId = ChannelId.make("channel:a");

function shell(overrides: Partial<ChannelShell> = {}): ChannelShell {
  return {
    ownerEnvironmentId: environmentId,
    channelId,
    name: "release",
    description: "",
    permissionLevel: "full-access",
    memberCount: 0,
    muted: false,
    pinned: false,
    archived: false,
    unreadCount: 0,
    unreadTagCount: 0,
    latestMessageAt: null,
    deliveryHeld: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function message(seq: number, overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    id: ChannelMessageId.make(`message-${seq}`),
    seq,
    author: { kind: "user" },
    text: `message ${seq}`,
    tags: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function member(thread: string, lastReadSeq: number, title = thread): ChannelMember {
  return { environmentId, threadId: ThreadId.make(thread), title, lastReadSeq };
}

function snapshot(messages: ReadonlyArray<ChannelMessage>, members: ChannelMember[] = []) {
  return reduceChannelStream(null, {
    type: "snapshot",
    messages,
    before: messages[0] && messages[0].seq > 1 ? messages[0].seq : null,
    members,
    userLastReadSeq: 0,
  })!;
}

describe("reduceChannelList", () => {
  it("replaces, appends and removes channels after the snapshot", () => {
    const other = shell({ channelId: ChannelId.make("channel:b"), name: "other" });
    let state = reduceChannelList(null, { type: "changed", channel: shell() });
    expect(state).toBeNull();
    state = reduceChannelList(null, { type: "snapshot", channels: [shell()] });
    state = reduceChannelList(state, { type: "changed", channel: shell({ unreadCount: 2 }) });
    state = reduceChannelList(state, { type: "changed", channel: other });
    expect(state?.map((channel) => [channel.name, channel.unreadCount])).toEqual([
      ["release", 2],
      ["other", 0],
    ]);
    state = reduceChannelList(state, {
      type: "removed",
      channel: { ownerEnvironmentId: environmentId, channelId },
    });
    expect(state?.map((channel) => channel.name)).toEqual(["other"]);
  });
});

describe("sidebar unread state", () => {
  it("hides archived channels and puts pinned ones first", () => {
    const rows = sidebarChannels([
      shell({ channelId: ChannelId.make("c:1"), name: "beta" }),
      shell({ channelId: ChannelId.make("c:2"), name: "alpha" }),
      shell({ channelId: ChannelId.make("c:3"), name: "zeta", pinned: true }),
      shell({ channelId: ChannelId.make("c:4"), name: "gone", archived: true }),
    ]);
    expect(rows.map((row) => row.name)).toEqual(["zeta", "alpha", "beta"]);
  });

  it("searches channel names first, with or without a leading #", () => {
    const rows = [
      shell({ channelId: ChannelId.make("c:1"), name: "release", description: "" }),
      shell({ channelId: ChannelId.make("c:2"), name: "ops", description: "release train" }),
      shell({ channelId: ChannelId.make("c:3"), name: "design", description: "" }),
    ];
    expect(searchSidebarChannels(rows, "#relea").map((row) => row.name)).toEqual([
      "release",
      "ops",
    ]);
    expect(searchSidebarChannels(rows, "#")).toEqual([]);
  });

  it("never marks a muted channel unread", () => {
    expect(channelShowsUnread({ muted: false, unreadCount: 1 })).toBe(true);
    expect(channelShowsUnread({ muted: true, unreadCount: 3 })).toBe(false);
  });

  it("sums mentions on a collapsed list and counts a muted channel only for mentions", () => {
    expect(
      channelListAttention([
        { muted: true, unreadCount: 4, unreadTagCount: 2 },
        { muted: false, unreadCount: 0, unreadTagCount: 1 },
      ]),
    ).toEqual({ mentions: 3, unread: false });
    expect(channelListAttention([{ muted: false, unreadCount: 1, unreadTagCount: 0 }])).toEqual({
      mentions: 0,
      unread: true,
    });
  });

  it("reports only growth in unread tags, muted or not", () => {
    const previous = new Map([[`${environmentId}\u0000${channelId}`, 1]]);
    expect(newChannelTags(previous, [shell({ unreadTagCount: 1 })])).toEqual([]);
    expect(
      newChannelTags(previous, [shell({ unreadTagCount: 3, muted: true })]).map(
        ({ added }) => added,
      ),
    ).toEqual([2]);
    expect(
      newChannelTags(new Map(), [shell({ unreadTagCount: 1 })]).map(({ added }) => added),
    ).toEqual([1]);
  });
});

describe("reduceChannelStream", () => {
  it("ignores events before the snapshot", () => {
    expect(reduceChannelStream(null, { type: "message.posted", message: message(1) })).toBeNull();
  });

  it("appends posted messages in order and replaces a repeat", () => {
    let state: ChannelViewState | null = snapshot([message(1), message(3)]);
    state = reduceChannelStream(state, { type: "message.posted", message: message(4) });
    state = reduceChannelStream(state, { type: "message.posted", message: message(2) });
    state = reduceChannelStream(state, {
      type: "message.posted",
      message: message(3, { text: "again" }),
    });
    expect(state?.messages.map((held) => [held.seq, held.text])).toEqual([
      [1, "message 1"],
      [2, "message 2"],
      [3, "again"],
      [4, "message 4"],
    ]);
  });

  it("keeps amendments of messages outside the window for older pages", () => {
    let state: ChannelViewState | null = snapshot([message(5)]);
    const amended = message(2, { amendment: { text: "never mind", amendedAt: "2026-12-02" } });
    state = reduceChannelStream(state, { type: "message.amended", message: amended });
    const merged = mergeChannelMessages(state!, {
      messages: [message(2), message(3), message(4)],
      before: 2,
    });
    expect(merged.messages.map((held) => held.amendment?.text ?? null)).toEqual([
      "never mind",
      null,
      null,
      null,
    ]);
    expect(merged.before).toBe(2);
  });

  it("replaces a message's reactions, in the window and on older pages", () => {
    const check = [{ kind: "check" as const, by: [{ kind: "user" as const }] }];
    let state: ChannelViewState | null = snapshot([message(5)]);
    state = reduceChannelStream(state, {
      type: "reactions.changed",
      messageId: message(5).id,
      seq: 5,
      reactions: check,
    });
    state = reduceChannelStream(state, {
      type: "reactions.changed",
      messageId: message(3).id,
      seq: 3,
      reactions: check,
    });
    expect(state?.messages[0]?.reactions).toEqual(check);
    const merged = mergeChannelMessages(state!, { messages: [message(3), message(4)], before: 3 });
    expect(merged.messages.map((held) => held.reactions?.length ?? 0)).toEqual([1, 0, 1]);
    state = reduceChannelStream(state, {
      type: "reactions.changed",
      messageId: message(5).id,
      seq: 5,
      reactions: [],
    });
    expect(state?.messages[0]).toEqual(message(5));
  });

  it("holds the user's pending posts until the owner's copy arrives", () => {
    const pending = message(0, { id: ChannelMessageId.make("message-pending"), text: "queued" });
    let state: ChannelViewState | null = snapshot([message(1)]);
    state = reduceChannelStream(state, { type: "pendingPosts.changed", pendingPosts: [pending] });
    expect(state?.pendingPosts.map((held) => held.text)).toEqual(["queued"]);
    state = reduceChannelStream(state, {
      type: "message.posted",
      message: { ...pending, seq: 2 },
    });
    expect(state?.pendingPosts).toEqual([]);
    state = reduceChannelStream(state, { type: "pendingPosts.changed", pendingPosts: [pending] });
    expect(state?.pendingPosts).toEqual([]);
  });

  it("moves read markers and tracks members and the hold", () => {
    let state: ChannelViewState | null = snapshot([message(1)], [member("a", 0)]);
    state = reduceChannelStream(state, {
      type: "readMarker.moved",
      reader: { kind: "agent", environmentId, threadId: ThreadId.make("a") },
      lastReadSeq: 1,
    });
    state = reduceChannelStream(state, {
      type: "readMarker.moved",
      reader: { kind: "user" },
      lastReadSeq: 1,
    });
    state = reduceChannelStream(state, { type: "member.changed", member: member("b", 0) });
    state = reduceChannelStream(state, {
      type: "member.removed",
      member: { environmentId, threadId: ThreadId.make("a") },
    });
    state = reduceChannelStream(state, { type: "hold.changed", deliveryHeld: true });
    expect(state?.members.map((held) => held.threadId)).toEqual(["b"]);
    expect(state?.userLastReadSeq).toBe(1);
    expect(state?.deliveryHeld).toBe(true);
  });

  it("names a member that left by the title it left with until it joins again", () => {
    const a = { environmentId, threadId: ThreadId.make("a") };
    const left = { ...a, title: "Fix the build", leftAt: "2026-12-02T00:00:00.000Z" };
    let state: ChannelViewState | null = snapshot([message(1)], [member("a", 0, "Fixing")]);
    expect(channelMemberTitle(state, a)).toBe("Fixing");
    state = reduceChannelStream(state, { type: "member.removed", member: a, former: left });
    expect([state?.members, channelMemberTitle(state!, a)]).toEqual([[], "Fix the build"]);
    expect(channelMemberTitle(state!, { threadId: a.threadId })).toBe("Fix the build");
    expect(channelMemberTitle(state!, { ...a, threadId: ThreadId.make("never") })).toBeNull();
    state = reduceChannelStream(state, { type: "member.changed", member: member("a", 1, "Back") });
    expect([state?.formerMembers, channelMemberTitle(state!, a)]).toEqual([[], "Back"]);
  });

  it("keeps the pins and their messages current, in the window or not", () => {
    const pinOf = (held: ChannelMessage) => ({
      message: held,
      pinnedBy: { kind: "user" as const },
      pinnedAt: "2026-12-02T00:00:00.000Z",
    });
    let state: ChannelViewState | null = reduceChannelStream(null, {
      type: "snapshot",
      messages: [message(5)],
      before: 5,
      members: [],
      userLastReadSeq: 0,
      pins: [pinOf(message(2))],
    });
    expect(state?.pins.map((pin) => pin.message.seq)).toEqual([2]);
    state = reduceChannelStream(state, {
      type: "pins.changed",
      pins: [pinOf(message(5)), pinOf(message(2))],
    });
    const amendment = { text: "fixed", amendedAt: "2026-12-03T00:00:00.000Z" };
    state = reduceChannelStream(state, {
      type: "message.amended",
      message: message(2, { amendment }),
    });
    const check = [{ kind: "check" as const, by: [{ kind: "user" as const }] }];
    state = reduceChannelStream(state, {
      type: "reactions.changed",
      messageId: message(5).id,
      seq: 5,
      reactions: check,
    });
    expect(state?.pins.map((pin) => [pin.message.amendment?.text, pin.message.reactions])).toEqual([
      [undefined, check],
      ["fixed", undefined],
    ]);
    state = reduceChannelStream(state, { type: "pins.changed", pins: [] });
    expect(state?.pins).toEqual([]);
  });

  it("takes a reaction's delivery to its author as it changes", () => {
    const reviewer = { kind: "agent" as const, environmentId, threadId: ThreadId.make("r") };
    let state: ChannelViewState | null = snapshot([message(1)]);
    const reacted = (delivered: boolean) =>
      reduceChannelStream(state, {
        type: "reactions.changed",
        messageId: message(1).id,
        seq: 1,
        reactions: [{ kind: "check", by: [{ ...reviewer, delivered }] }],
      });
    state = reacted(false);
    expect(state?.messages[0]?.reactions?.[0]?.by[0]).toMatchObject({ delivered: false });
    state = reacted(true);
    expect(state?.messages[0]?.reactions?.[0]?.by[0]).toMatchObject({ delivered: true });
  });
});

describe("channelMessageDisplay", () => {
  it("shows the current text and when it was edited, or that it was withdrawn", () => {
    expect(channelMessageDisplay(message(1))).toEqual({
      text: "message 1",
      editedAt: null,
      withdrawn: false,
    });
    const at = "2026-12-02T00:00:00.000Z";
    expect(
      channelMessageDisplay(message(1, { amendment: { text: "fixed", amendedAt: at } })),
    ).toEqual({ text: "fixed", editedAt: at, withdrawn: false });
    expect(channelMessageDisplay(message(1, { amendment: { text: "", amendedAt: at } }))).toEqual({
      text: "",
      editedAt: at,
      withdrawn: true,
    });
  });
});

describe("channelMessagePreview", () => {
  it("gives the first line as plain text with mentions named", () => {
    const nameOf = (target: { readonly kind: string }) =>
      target.kind === "user" ? "@you" : "@someone";
    expect(channelMessagePreview("\n## <@user> Ship **Friday**?\nDetails follow.", nameOf)).toBe(
      "@you Ship Friday?",
    );
    expect(channelMessagePreview("- `migrate` first", nameOf)).toBe("migrate first");
  });
});

describe("mergeChannelMessages", () => {
  it("drops older pages that no longer reach the live window", () => {
    const live = snapshot([message(60), message(61)]);
    const merged = mergeChannelMessages(live, { messages: [message(10)], before: null });
    expect(merged.messages.map((held) => held.seq)).toEqual([60, 61]);
    expect(merged.before).toBe(60);
  });
});

describe("replies", () => {
  const reply = (seq: number, root: number, overrides: Partial<ChannelMessage> = {}) =>
    message(seq, {
      replyTo: { id: ChannelMessageId.make(`message-${root}`), seq: root },
      ...overrides,
    });
  const shape = (
    messages: ReadonlyArray<ChannelMessage>,
    expanded: ReadonlyArray<number> = [],
    roots: ReadonlyArray<ChannelMessage> = [],
  ) =>
    channelTimeline({
      messages,
      pending: [],
      roots: new Map(roots.map((root) => [root.id, root])),
      expanded: new Set(expanded.map((seq) => ChannelMessageId.make(`message-${seq}`))),
    }).map((row) =>
      row.kind === "message"
        ? row.answers === undefined
          ? `${row.message.seq}`
          : `${row.message.seq}↳${row.answers?.seq ?? "?"}`
        : row.kind === "thread"
          ? `thread ${row.root.seq}: ${row.replies.map((held) => held.seq).join(",")}${row.expanded ? " open" : ""}`
          : row.kind === "reply"
            ? `  ${row.message.seq}`
            : `trace ${row.root.seq}: ${row.replies.map((held) => held.seq).join(",")}`,
    );

  it("groups replies under their root, collapsed, with a trace where time moved on", () => {
    const messages = [message(1), reply(2, 1), message(3), reply(4, 1), reply(5, 1), reply(6, 3)];
    expect(shape(messages)).toEqual(["1", "thread 1: 2,4,5", "3", "thread 3: 6", "trace 1: 4,5"]);
    expect(shape(messages, [1])).toEqual([
      "1",
      "thread 1: 2,4,5 open",
      "  2",
      "  4",
      "  5",
      "3",
      "thread 3: 6",
      "trace 1: 4,5",
    ]);
  });

  it("shows a reply alone, naming its root, until the root is loaded", () => {
    const root = message(1, { text: "Per-year?" });
    expect(shape([message(5), reply(6, 1)], [], [root])).toEqual(["5", "6↳1"]);
    expect(shape([message(5), reply(6, 2)])).toEqual(["5", "6↳?"]);
  });

  it("keeps roots older than the window current and drops them once a page holds them", () => {
    const root = message(1);
    let state = reduceChannelStream(null, {
      type: "snapshot",
      messages: [message(50)],
      before: 50,
      members: [],
      userLastReadSeq: 0,
    })!;
    state = reduceChannelStream(state, { type: "message.posted", message: reply(51, 1), root })!;
    expect([...state.roots.keys()]).toEqual([root.id]);
    state = reduceChannelStream(state, {
      type: "message.amended",
      message: { ...root, amendment: { text: "Changed", amendedAt: root.createdAt } },
    })!;
    expect(state.roots.get(root.id)?.amendment?.text).toBe("Changed");
    const merged = mergeChannelMessages(state, {
      messages: [root, ...Array.from({ length: 48 }, (_, index) => message(index + 2))],
      before: null,
    });
    expect(merged.roots?.size).toBe(0);
    expect(merged.messages[0]?.amendment?.text).toBe("Changed");
  });

  it("passes a marker over replies in a thread its agent does not follow", () => {
    const agent = (thread: string) => ({
      kind: "agent" as const,
      environmentId,
      threadId: ThreadId.make(thread),
    });
    const messages = [
      message(1, { author: agent("a") }),
      message(2),
      reply(3, 1),
      reply(4, 2, { tags: [agent("b")] }),
    ];
    const at = (members: ChannelMember[]) =>
      [...channelReadMarkers(messages, members)].map(([seq, held]) => [
        seq,
        held.map((m) => m.threadId),
      ]);
    // a wrote root 1, so it reads reply 3; c follows neither thread; b was mentioned in 4.
    expect(at([member("a", 4), member("b", 4), member("c", 4)])).toEqual([
      [3, ["a"]],
      [4, ["b"]],
      [2, ["c"]],
    ]);
  });
});

describe("channelReadMarkers", () => {
  it("puts each agent on the last shown message it has read", () => {
    const markers = channelReadMarkers(
      [message(3), message(5), message(8)],
      [member("a", 6), member("b", 5), member("c", 2), member("d", 9)],
    );
    expect([...markers].map(([seq, held]) => [seq, held.map((m) => m.threadId)])).toEqual([
      [5, ["a", "b"]],
      [8, ["d"]],
    ]);
  });

  it("moves a marker off its old message when the member reads on", () => {
    const messages = [message(3), message(5), message(8)];
    expect([...channelReadMarkers(messages, [member("a", 5)]).keys()]).toEqual([5]);
    expect([...channelReadMarkers(messages, [member("a", 8)]).keys()]).toEqual([8]);
  });
});

describe("channelReaderStanding", () => {
  const thread = (
    overrides: { working?: boolean; archived?: boolean; settled?: boolean } = {},
  ) => ({
    latestRun: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    interactionMode: "default" as const,
    archivedAt: overrides.archived ? "2026-12-01T00:00:00.000Z" : null,
    settledOverride: overrides.settled ? ("settled" as const) : null,
    runtime: overrides.working
      ? {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-12-01T00:00:00.000Z",
        }
      : null,
  });
  const standing = (input: Partial<Parameters<typeof channelReaderStanding>[0]>) =>
    channelReaderStanding({
      lastReadSeq: 3,
      latestSeq: 5,
      deliveryHeld: false,
      thread: thread(),
      ...input,
    });

  it("reads as caught up on the latest message, whatever else holds", () => {
    expect(standing({ lastReadSeq: 5, deliveryHeld: true })).toBe("caught-up");
  });

  it("names the first reason in order: hold, archive, work, settled", () => {
    const all = thread({ working: true, archived: true, settled: true });
    expect(standing({ deliveryHeld: true, thread: all })).toBe("held");
    expect(standing({ thread: all })).toBe("archived");
    expect(standing({ thread: thread({ working: true, settled: true }) })).toBe("working");
    expect(standing({ thread: thread({ settled: true }) })).toBe("settled");
    expect(standing({})).toBe("pending");
  });

  it("knows only the hold without the thread's shell", () => {
    expect(standing({ thread: null })).toBe("pending");
    expect(standing({ thread: null, deliveryHeld: true })).toBe("held");
  });
});

describe("mentions", () => {
  it("finds the mention being typed", () => {
    expect(channelMentionQuery("hi @Rev", 7)).toEqual({ start: 3, query: "rev" });
    expect(channelMentionQuery("mail@host", 9)).toBeNull();
    expect(channelMentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(channelMentionQuery("see @src/App.tsx", 16)).toEqual({ start: 4, query: "src/app.tsx" });
  });

  it("posts mention chips as their tokens and other chips as written", () => {
    const docs = channelMentionChip("<@thread:docs>", "@Docs [team]");
    const everyone = channelMentionChip("<@channel>", "@channel");
    const draft = withChannelMentionChip(
      withChannelMentionChip(EMPTY_CHANNEL_DRAFT_MENTIONS, docs),
      everyone,
    );
    expect(withChannelMentionChip(draft, docs)).toBe(draft);
    const stranger = channelMentionChip("<@thread:x>", "@Stranger");
    const file = "[a.ts](t3-context://v1/file/abc)";
    expect(
      channelDraftMessage(
        `${docs.markdown} and ${everyone.markdown}, ${stranger.markdown} ${file}`,
        draft,
      ),
    ).toBe(`<@thread:docs> and <@channel>, @Stranger ${file}`);
  });

  it("turns a posted message back into a draft that posts the same text", () => {
    const posted = [
      "<@thread-a> and <@channel>: see `<@thread-b>` and [ask <@user>](https://example.com)",
      "> [Analyst](t3-channel-message:12?from=thread-a):",
      "> quoted <\u2060@here",
    ].join("\n");
    const edited = channelDraftFromMessage(posted, (target) =>
      target.kind === "thread" ? `@${target.threadId}` : `@${target.kind}`,
    );
    expect(edited.mentions.tokens.map((entry) => entry.token)).toEqual([
      "<@thread-a>",
      "<@channel>",
    ]);
    expect(edited.text).not.toContain("<@thread-a>");
    expect(channelDraftMessage(edited.text, edited.mentions)).toBe(posted);
  });

  it("splits text into runs and mentions", () => {
    expect(splitChannelMentions("<@user> ask <@thread:a:b>, <@channel>!")).toEqual([
      { kind: "mention", target: { kind: "user" }, inLink: false },
      { kind: "text", text: " ask " },
      { kind: "mention", target: { kind: "thread", threadId: "thread:a:b" }, inLink: false },
      { kind: "text", text: ", " },
      { kind: "mention", target: { kind: "channel" }, inLink: false },
      { kind: "text", text: "!" },
    ]);
    expect(splitChannelMentions("<@here> ok")[0]).toEqual({
      kind: "mention",
      target: { kind: "here" },
      inLink: false,
    });
    expect(splitChannelMentions("a <@ b> c")).toEqual([{ kind: "text", text: "a <@ b> c" }]);
  });

  it("leaves mentions in code as written and marks those in a link's text", () => {
    const mentions = (text: string) =>
      splitChannelMentions(text).flatMap((segment) =>
        segment.kind === "mention" ? [segment.inLink] : [],
      );
    expect(splitChannelMentions("run `<@user>` now")).toEqual([
      { kind: "text", text: "run `<@user>` now" },
    ]);
    expect(mentions("``a ` <@user> `` <@channel>")).toEqual([false]);
    expect(mentions("```ts\n<@user>\n```\n<@channel>")).toEqual([false]);
    expect(mentions("~~~~\n<@user>\n~~~\n<@channel>")).toEqual([]);
    expect(mentions("  ```\n<@user>")).toEqual([]);
    expect(mentions("an unclosed ` <@user>")).toEqual([false]);
    expect(mentions("`spans stop\n\nat a blank line <@user>`")).toEqual([false]);
    expect(mentions("\\`<@user>`")).toEqual([false]);
    expect(mentions("[ask <@user>](https://example.com) <@channel>")).toEqual([true, false]);
    expect(mentions("`[x <@user>](y)`")).toEqual([]);
  });

  it("writes old tags in front only when the text has no mention", () => {
    const tags = [
      { kind: "user" as const },
      { kind: "agent" as const, environmentId, threadId: ThreadId.make("t") },
    ];
    expect(withLegacyTagMentions("Ship?", { text: "Ship?", tags })).toBe("<@user> <@t> Ship?");
    expect(withLegacyTagMentions("<@user> Ship?", { text: "<@user> Ship?", tags })).toBe(
      "<@user> Ship?",
    );
    expect(withLegacyTagMentions("Ship?", { text: "Ship?", tags: [] })).toBe("Ship?");
  });
});

describe("planChannelMarkRead", () => {
  const base = { latestSeq: 5, userLastReadSeq: 3, sentSeq: 0, sentAt: 0, now: 10_000 };
  it("sends at once, waits for the throttle, or does nothing", () => {
    expect(planChannelMarkRead(base)).toEqual({ kind: "now", seq: 5 });
    expect(planChannelMarkRead({ ...base, sentSeq: 4, sentAt: 9_500 })).toEqual({
      kind: "later",
      delayMs: 1_500,
    });
    expect(planChannelMarkRead({ ...base, userLastReadSeq: 5 })).toEqual({ kind: "none" });
    expect(planChannelMarkRead({ ...base, sentSeq: 5 })).toEqual({ kind: "none" });
  });

  it("offers threads that are not members, matched by the query", () => {
    const thread = (id: string, title: string, environment = environmentId) => ({
      environmentId: environment,
      id: ThreadId.make(id),
      title,
      branch: null,
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      latestUserMessageAt: null,
      opens: null,
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
    });
    const items = channelInviteCandidates({
      shells: [
        thread("member", "Review bot"),
        thread("other", "Review docs"),
        thread("far", "Review far", EnvironmentId.make("elsewhere")),
        thread("unrelated", "Deploy"),
      ],
      environmentId,
      members: [{ environmentId, threadId: ThreadId.make("member") }],
      query: "review",
      now: Date.parse("2026-10-02T00:00:00.000Z"),
      threadOpens: makeThreadOpenLedger(),
    });
    expect(items.map((item) => item.thread.threadId)).toEqual(["other"]);
    // Before anything is typed, non-members are still offered so they can be invited.
    expect(
      channelInviteCandidates({
        shells: [thread("member", "Review bot"), thread("other", "Review docs")],
        environmentId,
        members: [{ environmentId, threadId: ThreadId.make("member") }],
        query: "",
        now: 0,
        threadOpens: makeThreadOpenLedger(),
      }).map((item) => item.thread.threadId),
    ).toEqual(["other"]);
  });

  it("prompts to invite a written reference until it joins, is deleted or turned down", () => {
    const threadId = ThreadId.make("thread:docs");
    const draft = {
      ...EMPTY_CHANNEL_DRAFT_MENTIONS,
      references: [{ name: "@Docs", threadId }],
    };
    expect(channelInvitePrompt(draft, "ask @Docs please")).toEqual({ name: "@Docs", threadId });
    expect(channelInvitePrompt(draft, "ask @Docsy please")).toBeNull();
    expect(channelInvitePrompt({ ...draft, dismissed: [threadId] }, "@Docs")).toBeNull();

    const joined = inviteChannelReference(draft, "ask @Docs, @Docsy and @Docs", threadId);
    expect(joined.draft.references).toEqual([]);
    expect(channelInvitePrompt(joined.draft, joined.text)).toBeNull();
    expect(channelDraftMessage(joined.text, joined.draft)).toBe(
      "ask <@thread:docs>, @Docsy and @Docs",
    );
    const deleted = inviteChannelReference(draft, "ask nobody", threadId);
    expect(deleted).toEqual({ draft: { ...draft, references: [] }, text: "ask nobody" });
  });
});
