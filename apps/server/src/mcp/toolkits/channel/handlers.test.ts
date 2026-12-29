import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as Channels from "../../../channels/ChannelService.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("mcp-channel-environment");
const lead = ThreadId.make("mcp-channel-lead");
const peer = ThreadId.make("mcp-channel-peer");
const narrow = ThreadId.make("mcp-channel-narrow");
const fenced = ThreadId.make("mcp-channel-fenced");

const threads: ReadonlyArray<OrchestrationV2ThreadShell> = [
  McpToolAccessTestkit.liveThreadShell(lead, { activeRunId: RunId.make("run:lead") }),
  McpToolAccessTestkit.liveThreadShell(peer, { activeRunId: RunId.make("run:peer") }),
  McpToolAccessTestkit.liveThreadShell(narrow, {
    runtimeMode: "approval-required",
    activeRunId: RunId.make("run:narrow"),
  }),
  {
    ...McpToolAccessTestkit.liveThreadShell(fenced, { activeRunId: RunId.make("run:fenced") }),
    linkOrigin: { sessionId: "link-session", label: "Laptop", access: "auto-accept-edits" },
  },
];

const seedThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const events = threads.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => [
      {
        id: EventId.make(`seed:channel:thread:${index}`),
        type: "thread.created",
        threadId: shell.id,
        occurredAt: shell.createdAt,
        payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make(`seed:channel:run:${index}`),
        type: "run.created",
        threadId: shell.id,
        runId: shell.activeRunId!,
        occurredAt: shell.createdAt,
        payload: {
          id: shell.activeRunId!,
          threadId: shell.id,
          ordinal: 1,
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:channel:${index}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: shell.createdAt,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ]);
    yield* eventSink.write({ events });
  }),
);

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-channel-",
  name: "mcp-channel",
  environmentDescriptor: {
    environmentId,
    label: "Test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: false },
  },
});

const layer = McpHttpServer.layerChannelToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(Channels.layerMemory),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(seedThreads.pipe(Layer.provideMerge(layerBase))),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-channel", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-channel", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const asThread = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `mcp-channel:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const text = result.content[0];
    const error: { readonly message: string } | undefined =
      result.isError === true
        ? { message: text?.type === "text" ? String(JSON.parse(text.text).message) : "" }
        : undefined;
    // Tool results are checked by shape below; their schemas are the toolkit's.
    const ok = (result.isError === true ? undefined : result.structuredContent) as
      | Record<string, any>
      | undefined;
    return { error, ok };
  });

it.layer(layer)("channel toolkit", (it) => {
  it.effect("creates, posts and reads as the calling thread, and moves its read marker", () =>
    Effect.gen(function* () {
      const created = yield* call(asThread(lead), "t3_channel_create", {
        name: "release",
        description: "Ship 1.2",
      });
      const channel = created.ok!.channelId as string;
      expect(
        (yield* call(asThread(lead), "t3_channel_members", {
          channel,
          action: "invite",
          threadId: peer,
        })).ok,
      ).toEqual({
        invited: { threadId: peer, title: peer },
      });

      const posted = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: `@${peer} can you take the changelog? @user FYI`,
      });
      expect(posted.ok?.note).toBeUndefined();
      const long = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: "x".repeat(2000),
      });
      expect(long.ok?.note).toContain("long for a channel");

      expect((yield* call(asThread(peer), "t3_channel_read", {})).ok).toEqual({
        channels: [
          {
            channelId: channel,
            name: "release",
            description: "Ship 1.2",
            unread: 2,
            unreadTags: 1,
          },
        ],
      });
      const read = yield* call(asThread(peer), "t3_channel_read", { channel, unread: true });
      expect(read.ok).toMatchObject({
        name: "release",
        members: [{ threadId: lead }, { threadId: peer, you: true }],
        messages: [
          { from: lead, text: "<@you> can you take the changelog? <@user> FYI" },
          { from: lead },
        ],
      });
      expect((yield* call(asThread(peer), "t3_channel_read", {})).ok?.channels[0]).toMatchObject({
        unread: 0,
        unreadTags: 0,
      });
      expect(
        (yield* call(asThread(peer), "t3_channel_read", { channel, unread: true })).ok?.messages,
      ).toEqual([]);

      const reacted = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        react: { seq: 1, kind: "check" },
      });
      expect(reacted.ok).toEqual({});
      expect(
        (yield* call(asThread(lead), "t3_channel_read", { channel })).ok?.messages[0],
      ).toMatchObject({ reactions: { check: [peer] } });
      const nothing = yield* call(asThread(peer), "t3_channel_post", { channel });
      expect(nothing.error?.message).toContain("Pass `text` or `react`");

      // Only the author amends.
      const messageId = posted.ok!.messageId as string;
      const foreign = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        text: "Never mind",
        amends: messageId,
      });
      expect(foreign.error?.message).toContain("Only the author");
      const amended = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: "",
        amends: messageId,
      });
      expect(amended.ok).toEqual({ messageId });
      const reread = yield* call(asThread(peer), "t3_channel_read", { channel });
      expect(reread.ok?.messages[0]).toMatchObject({
        text: "",
        amendedFrom: "<@you> can you take the changelog? <@user> FYI",
      });

      // A non-member reads nothing and cannot post.
      const outsider = yield* call(asThread(narrow), "t3_channel_read", { channel });
      expect(outsider.error?.message).toContain("Only members");

      // What a member wrote keeps its name after it leaves; the members are those still in.
      yield* call(asThread(peer), "t3_channel_members", { channel, action: "leave" });
      expect((yield* call(asThread(lead), "t3_channel_read", { channel })).ok).toMatchObject({
        members: [{ threadId: lead, you: true }],
        left: [{ threadId: peer, title: peer }],
      });
    }),
  );

  it.effect("pins as it posts, pins and unpins by seq, and lists the pins on read", () =>
    Effect.gen(function* () {
      const created = yield* call(asThread(lead), "t3_channel_create", {
        name: "pins",
        description: "",
      });
      const channel = created.ok!.channelId as string;
      yield* call(asThread(lead), "t3_channel_members", {
        channel,
        action: "invite",
        threadId: peer,
      });
      const asked = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: "@user Ship on Friday or Monday?\nFriday needs the migration first.",
        pin: true,
      });
      expect(asked.ok?.messageId).toBeDefined();
      // Each reads first: a post over unread messages would come back unposted.
      yield* call(asThread(peer), "t3_channel_read", { channel, unread: true });
      yield* call(asThread(peer), "t3_channel_post", { channel, text: "Migration is blocked." });
      yield* call(asThread(lead), "t3_channel_read", { channel, unread: true });
      yield* call(asThread(lead), "t3_channel_post", { channel, text: "Tests pass." });

      // The name, with or without `#`, and the bare uuid reach the channel like its id.
      const byName = yield* call(asThread(peer), "t3_channel_post", { channel: "#Pins", pin: 2 });
      expect(byName.ok).toEqual({});
      yield* call(asThread(peer), "t3_channel_post", {
        channel: channel.replace("channel:", ""),
        unpin: 2,
      });
      const unknown = yield* call(asThread(peer), "t3_channel_post", { channel: "nope", pin: 2 });
      expect(unknown.error?.message).toContain("You are in no channel named nope");
      const pinned = yield* call(asThread(peer), "t3_channel_post", { channel, pin: 2 });
      expect(pinned.ok).toEqual({});
      expect((yield* call(asThread(peer), "t3_channel_read", { channel })).ok?.pinned).toEqual([
        { seq: 2, from: peer, text: "Migration is blocked." },
        { seq: 1, from: lead, text: "<@user> Ship on Friday or Monday?" },
      ]);

      // Resolved: unpinned by seq; a read with no pins lists none.
      yield* call(asThread(lead), "t3_channel_post", { channel, unpin: 1 });
      yield* call(asThread(peer), "t3_channel_post", { channel, unpin: 2 });
      expect((yield* call(asThread(lead), "t3_channel_read", { channel })).ok?.pinned).toBe(
        undefined,
      );
      // A thread holding an older copy of the tool sends the seq as a string, or names the message.
      yield* call(asThread(peer), "t3_channel_post", { channel, pin: "3" });
      const byId = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        amends: asked.ok!.messageId,
        pin: true,
      });
      expect(byId.ok).toEqual({ messageId: asked.ok!.messageId });
      expect(
        (yield* call(asThread(lead), "t3_channel_read", { channel })).ok?.pinned?.map(
          (pin: { readonly seq: number }) => pin.seq,
        ),
      ).toEqual([1, 3]);
      yield* call(asThread(lead), "t3_channel_post", { channel, unpin: "1" });
      yield* call(asThread(lead), "t3_channel_post", { channel, unpin: 3 });
      const bare = yield* call(asThread(lead), "t3_channel_post", { channel, pin: true });
      expect(bare.error?.message).toContain("Pass `text` with `pin: true`");
      const missing = yield* call(asThread(lead), "t3_channel_post", { channel, pin: 99 });
      expect(missing.error?.message).toContain("No message in this channel has seq 99");
    }),
  );

  it.effect("replies in a thread by seq and reads one thread with its replies", () =>
    Effect.gen(function* () {
      const created = yield* call(asThread(lead), "t3_channel_create", {
        name: "threads",
        description: "",
      });
      const channel = created.ok!.channelId as string;
      yield* call(asThread(lead), "t3_channel_members", {
        channel,
        action: "invite",
        threadId: peer,
      });
      yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: "Should invoice numbers stay per-year?\nThey reset in January.",
      });
      // Each reads first: a post over unread messages would come back unposted.
      yield* call(asThread(peer), "t3_channel_read", { channel, unread: true });
      yield* call(asThread(peer), "t3_channel_post", { channel, text: "CI is green." });
      const answered = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        text: "Keep them per-year.",
        replyTo: 1,
      });
      expect(answered.ok?.messageId).toBeDefined();
      // A reply to a reply joins the same thread.
      yield* call(asThread(lead), "t3_channel_read", { channel, unread: true });
      yield* call(asThread(lead), "t3_channel_post", { channel, text: "Agreed.", replyTo: 3 });
      const amendReply = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: "x",
        amends: answered.ok!.messageId,
        replyTo: 1,
      });
      expect(amendReply.error?.message).toContain("`replyTo` goes with the `text`");

      const replyTo = '[1] "Should invoice numbers stay per-year?"';
      expect((yield* call(asThread(peer), "t3_channel_read", { channel })).ok?.messages).toEqual([
        expect.not.objectContaining({ replyTo: expect.anything() }),
        expect.not.objectContaining({ replyTo: expect.anything() }),
        expect.objectContaining({ seq: 3, replyTo }),
        expect.objectContaining({ seq: 4, from: lead, replyTo }),
      ]);
      // One thread, by a reply's seq: its root and replies, and no marker moves.
      const before = (yield* call(asThread(peer), "t3_channel_read", {})).ok?.channels[0];
      const thread = yield* call(asThread(peer), "t3_channel_read", { channel, thread: 4 });
      expect(
        thread.ok?.messages.map((message: { seq: number; text: string }) => [
          message.seq,
          message.text,
        ]),
      ).toEqual([
        [1, "Should invoice numbers stay per-year?\nThey reset in January."],
        [3, "Keep them per-year."],
        [4, "Agreed."],
      ]);
      expect((yield* call(asThread(peer), "t3_channel_read", {})).ok?.channels[0]).toEqual(before);

      // A withdrawn root takes no replies.
      yield* call(asThread(lead), "t3_channel_post", {
        channel,
        text: "",
        amends: (yield* call(asThread(lead), "t3_channel_read", { channel })).ok?.messages[0].id,
      });
      const late = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        text: "One more thing",
        replyTo: 1,
      });
      expect(late.error?.message).toContain("withdrawn");
    }),
  );

  it.effect("an agent's post comes back with what others posted meanwhile, reactions aside", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* call(asThread(lead), "t3_channel_create", {
        name: "race",
        description: "",
      });
      const channel = created.ok!.channelId as string;
      const ref = { ownerEnvironmentId: environmentId, channelId: channel as never };
      yield* call(asThread(lead), "t3_channel_members", {
        channel,
        action: "invite",
        threadId: peer,
      });
      // The user's own posts never come back.
      yield* channels.post({ kind: "user" }, { channel: ref, text: "Which port?" });
      yield* channels.post({ kind: "user" }, { channel: ref, text: "Anyone?" });
      yield* call(asThread(lead), "t3_channel_read", { channel, unread: true });
      yield* call(asThread(peer), "t3_channel_read", { channel, unread: true });

      expect(
        (yield* call(asThread(lead), "t3_channel_post", { channel, text: "5173." })).ok,
      ).toEqual({ messageId: expect.any(String) });
      const back = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        text: "It is 5173.",
        react: { seq: 1, kind: "thumbs_up" },
      });
      expect(back.ok).toEqual({
        notPosted: true,
        arrived: [`[3] "${lead}" <@${lead}>: 5173.`],
        note: expect.stringContaining("nothing in your call was applied"),
      });
      // Not even the reaction; what arrived counts as read and is not given again.
      const read = yield* call(asThread(peer), "t3_channel_read", { channel });
      expect(read.ok?.messages[0].reactions).toBeUndefined();
      expect(
        (yield* call(asThread(peer), "t3_channel_read", { channel, unread: true })).ok?.messages,
      ).toEqual([]);
      // The same call again: the post and its reaction go through together.
      const retried = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        text: "It is 5173.",
        react: { seq: 1, kind: "thumbs_up" },
      });
      expect(retried.ok?.messageId).toBeDefined();
      const after = (yield* call(asThread(peer), "t3_channel_read", { channel })).ok?.messages;
      expect(after?.[0].reactions).toEqual({ thumbs_up: [peer] });
      expect(after?.[3]).toMatchObject({ seq: 4, text: "It is 5173." });

      // A reaction by another is nothing new: the post goes through.
      yield* call(asThread(lead), "t3_channel_post", { channel, react: { seq: 1, kind: "check" } });
      const posted = yield* call(asThread(peer), "t3_channel_post", {
        channel,
        text: "Same here.",
      });
      expect(posted.ok?.messageId).toBeDefined();
      // A reaction alone is never held back, unread messages or not.
      const reacted = yield* call(asThread(lead), "t3_channel_post", {
        channel,
        react: { seq: 5, kind: "thumbs_up" },
      });
      expect(reacted.ok).toEqual({});
    }),
  );

  it.effect("refuses invites across permission levels and across link fences", () =>
    Effect.gen(function* () {
      const created = yield* call(asThread(lead), "t3_channel_create", {
        name: "fences",
        description: "",
      });
      const channel = created.ok!.channelId as string;
      const acrossModes = yield* call(asThread(lead), "t3_channel_members", {
        channel,
        action: "invite",
        threadId: narrow,
      });
      expect(acrossModes.error?.message).toContain("exactly the channel's mode");
      const acrossLinks = yield* call(asThread(lead), "t3_channel_members", {
        channel,
        action: "invite",
        threadId: fenced,
      });
      expect(acrossLinks.error?.message).toContain("started from Laptop");
      const fromFence = yield* call(asThread(fenced), "t3_channel_create", {
        name: "laptop work",
        description: "",
      });
      const fencedInvite = yield* call(asThread(fenced), "t3_channel_members", {
        channel: fromFence.ok!.channelId,
        action: "invite",
        threadId: peer,
      });
      expect(fencedInvite.error?.message).toContain("may change only threads that link started");
      const unknown = yield* call(asThread(lead), "t3_channel_members", {
        channel,
        action: "invite",
        threadId: "mcp-channel-missing",
      });
      expect(unknown.error?.message).toContain("No thread has id");
    }),
  );

  it.effect("an outside app reads and posts as the user, marked, and moves no read marker", () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const channels = yield* Channels.ChannelService;
      const app = (
        client: Partial<McpInvocationContext.McpClientCaller> = {},
      ): McpInvocationContext.McpInvocationScope => ({
        environmentId,
        requestNamespace: "client:outside",
        thread: undefined,
        client: { sessionId: "outside", label: "Claude Code", access: "full-access", ...client },
        issuedAt: 0,
        capabilities: new Set(["orchestration"]),
      });
      const hidden = (scope: McpInvocationContext.McpInvocationScope, name: string) =>
        server.callTool({ name, arguments: {} }).pipe(
          Effect.flip,
          Effect.map((error) => error.message.includes(`Tool '${name}' not found`)),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      // Only reading and posting act for the user; the rest stay thread-only, and a linked
      // environment shares channels through sync.
      expect(yield* hidden(app(), "t3_channel_create")).toBe(true);
      expect(yield* hidden(app(), "t3_channel_members")).toBe(true);
      expect(yield* hidden(app({ linked: true }), "t3_channel_read")).toBe(true);

      const created = yield* call(asThread(lead), "t3_channel_create", {
        name: "outside",
        description: "Work with the terminal",
      });
      const channel = created.ok!.channelId as string;
      yield* call(asThread(lead), "t3_channel_post", { channel, text: "Tests are green." });
      const userMarker = Effect.map(
        channels.list(),
        (shells) => shells.find((shell) => shell.channelId === channel)?.unreadCount,
      );
      expect(yield* userMarker).toBe(1);

      const listed = (yield* call(app(), "t3_channel_read", {})).ok?.channels;
      expect(listed).toContainEqual({
        channelId: channel,
        name: "outside",
        description: "Work with the terminal",
      });
      const read = yield* call(app(), "t3_channel_read", { channel: "#outside" });
      expect(read.ok).toMatchObject({
        members: [{ threadId: lead, title: lead }],
        messages: [{ seq: 1, from: lead, text: "Tests are green." }],
      });
      expect(read.ok?.members[0].you).toBeUndefined();
      const unread = yield* call(app(), "t3_channel_read", { channel, unread: true });
      expect(unread.error?.message).toContain("an outside app has none");

      // The mark comes from the client's registered name, a generic one when it has none.
      const posted = yield* call(app(), "t3_channel_post", {
        channel,
        text: "Ship it @lead",
        replyTo: 1,
      });
      yield* call(app({ label: "MCP client" }), "t3_channel_post", { channel, text: "Seen." });
      expect(yield* userMarker).toBe(1);
      const after = (yield* call(asThread(lead), "t3_channel_read", { channel })).ok?.messages;
      expect(after?.slice(1)).toMatchObject([
        { seq: 2, from: "user", via: "Claude Code", replyTo: '[1] "Tests are green."' },
        { seq: 3, from: "user", via: "an outside app" },
      ]);

      // It amends what it posted itself, never what the user typed.
      const typed = yield* channels.post(
        { kind: "user" },
        { channel: { ownerEnvironmentId: environmentId, channelId: channel as never }, text: "Hi" },
      );
      const foreign = yield* call(app(), "t3_channel_post", {
        channel,
        text: "Bye",
        amends: typed.message.id,
      });
      expect(foreign.error?.message).toContain("Only the author");
      const amended = yield* call(app(), "t3_channel_post", {
        channel,
        text: "Ship it on Monday",
        amends: posted.ok!.messageId,
      });
      expect(amended.ok?.messageId).toBe(posted.ok!.messageId);

      // What it cannot do here, and who cannot post at all.
      const react = yield* call(app(), "t3_channel_post", {
        channel,
        react: { seq: 1, kind: "check" },
      });
      expect(react.error?.message).toContain("only posts and amends its own messages");
      const readOnly = yield* call(app({ access: "read-only" }), "t3_channel_post", {
        channel,
        text: "x",
      });
      expect(readOnly.error?.message).toContain("read-only");
      const narrower = yield* call(app({ access: "auto" }), "t3_channel_post", {
        channel,
        text: "x",
      });
      expect(narrower.error?.message).toContain("above this app's auto access");
    }),
  );
});
