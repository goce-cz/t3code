// oxlint-disable effecttsgo/node-builtin-import -- seeds an upload and checks stored files synchronously
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChannelMessageId,
  type CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChannelRef } from "@t3tools/contracts/channel";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { formatChannelQuote } from "@t3tools/shared/channelQuotes";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Reactor from "./ChannelDeliveryReactor.ts";
import * as Channels from "./ChannelService.ts";

const environmentId = EnvironmentId.make("environment-local");

interface ThreadState {
  runtimeMode: RuntimeMode;
  working: boolean;
  deleted?: boolean;
  settled?: boolean;
}
const threadStates = new Map<string, ThreadState>();
const sends: Array<ThreadManagement.ThreadManagementSendInput> = [];
const receipts = new Map<CommandId, ThreadManagement.ThreadManagementSendResult>();
/** Commits the next send, then fails as a crash before the read markers move would. */
let crashAfterNextSend = false;

const shellOf = (threadId: ThreadId, state: ThreadState) =>
  ({
    id: threadId,
    title: `Title of ${threadId}`,
    projectId: ProjectId.make("project"),
    runtimeMode: state.runtimeMode,
    archivedAt: null,
    settledOverride: state.settled === true ? "settled" : null,
    pendingRuntimeRequest: null,
    activityRunStatus: state.working ? "running" : null,
    status: state.working ? "running" : "idle",
    pendingBackgroundTasks: [],
  }) as unknown as OrchestrationV2ThreadShell;

const threadManagement = {
  getThreadShell: (threadId: ThreadId) =>
    Effect.sync(() => {
      const state = threadStates.get(threadId);
      return state === undefined || state.deleted === true ? null : shellOf(threadId, state);
    }),
  sendToThread: (input: ThreadManagement.ThreadManagementSendInput) =>
    Effect.suspend(() => {
      const replay = receipts.get(input.commandId);
      if (replay !== undefined) {
        return Effect.succeed({
          ...replay,
          dispatch: { ...replay.dispatch, replayed: true as const },
        });
      }
      sends.push(input);
      const result = {
        dispatch: { sequence: sends.length, storedEvents: [] },
        message: {
          id: input.messageId,
          text: input.text,
          ...(input.channelDelivery === undefined
            ? {}
            : { channelDelivery: input.channelDelivery }),
        },
        delivery: threadStates.get(input.threadId)?.working ? "steered" : "started",
      } as unknown as ThreadManagement.ThreadManagementSendResult;
      receipts.set(input.commandId, result);
      if (crashAfterNextSend) {
        crashAfterNextSend = false;
        return Effect.die("crashed after the dispatch committed");
      }
      return Effect.succeed(result);
    }),
} as unknown as ThreadManagement.ThreadManagementService["Service"];

const layer = Layer.effect(Reactor.ChannelDeliveryReactor, Reactor.make).pipe(
  Layer.provideMerge(Channels.layerMemory),
  Layer.provide(
    Layer.mergeAll(
      NodeCrypto.layerSecureRandom,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Layer.succeed(ThreadManagement.ThreadManagementService, threadManagement),
      Layer.succeed(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.empty,
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-channel-delivery-" }),
      DocumentText.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  ),
);

/** An image uploaded to this environment, not yet sent anywhere. */
const stageUpload = Effect.fn("test.stageUpload")(function* (name: string) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const id = createPendingAttachmentId();
  NodeFS.mkdirSync(attachmentsDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${id}.png`), new Uint8Array([1, 2, 3]));
  return {
    type: "image" as const,
    id: ChatAttachmentId.make(id),
    name,
    mimeType: "image/png",
    sizeBytes: 3,
  };
});

const agent = (threadId: string) => ({
  kind: "agent" as const,
  environmentId,
  threadId: ThreadId.make(threadId),
});
const member = (threadId: string) => ({ environmentId, threadId: ThreadId.make(threadId) });
const user = { kind: "user" as const };

/** A channel of full-access members, all idle; the first thread creates it. */
const setUp = (threadIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    sends.length = 0;
    for (const threadId of threadIds) {
      threadStates.set(threadId, { runtimeMode: "full-access", working: false });
    }
    const channels = yield* Channels.ChannelService;
    const reactor = yield* Reactor.ChannelDeliveryReactor;
    const [creator, ...others] = threadIds;
    const created = yield* channels.create(agent(creator!), {
      ownerEnvironmentId: environmentId,
      name: `room-${creator}`,
      description: "Ship it",
    });
    const channel: ChannelRef = { ownerEnvironmentId: environmentId, channelId: created.channelId };
    for (const threadId of others) {
      yield* channels.inviteMember(agent(creator!), { channel, member: member(threadId) });
    }
    const deliverAll = Effect.forEach(threadIds, (threadId) => reactor.recheck(member(threadId)), {
      discard: true,
    }).pipe(Effect.andThen(reactor.drain));
    // Invite notices go out first, so the tests below start from quiet threads.
    yield* deliverAll;
    sends.length = 0;
    const markerOf = (threadId: string) =>
      channels
        .pendingDelivery(member(threadId))
        .pipe(
          Effect.map(
            (entries) =>
              entries.find((entry) => entry.channel.channelId === channel.channelId)?.lastReadSeq,
          ),
        );
    return { channels, reactor, channel, deliverAll, markerOf };
  });

const sentTo = (threadId: string) => sends.filter((send) => send.threadId === threadId);

it.layer(layer)("ChannelDeliveryReactor", (it) => {
  it.effect("an invited agent is told who invited it, with the latest history as context", () =>
    Effect.gen(function* () {
      sends.length = 0;
      threadStates.set("invite-a", { runtimeMode: "full-access", working: false });
      threadStates.set("invite-b", { runtimeMode: "full-access", working: true });
      const channels = yield* Channels.ChannelService;
      const reactor = yield* Reactor.ChannelDeliveryReactor;
      const created = yield* channels.create(agent("invite-a"), {
        ownerEnvironmentId: environmentId,
        name: "release",
        description: "Ship 1.2",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      for (let index = 1; index <= 11; index++) {
        yield* channels.post(agent("invite-a"), { channel, text: `note ${index}` });
      }
      yield* channels.post(user, { channel, text: "Who checks the changelog?" });
      yield* channels.inviteMember(agent("invite-a"), { channel, member: member("invite-b") });
      // Posted after joining, untagged: it waits while the invitee works.
      yield* channels.post(user, { channel, text: "after the invite" });
      yield* reactor.recheck(member("invite-a"));
      yield* reactor.recheck(member("invite-b"));
      yield* reactor.drain;

      assert.notInclude(sentTo("invite-a")[0]?.text ?? "", "invited you");
      const [notice] = sentTo("invite-b");
      const text = notice?.text ?? "";
      assert.strictEqual(notice?.mode, "auto");
      assert.deepStrictEqual([notice?.createdBy, notice?.creationSource], ["agent", "server"]);
      assert.include(text, `#release (${created.channelId})`);
      assert.include(
        text,
        '"Title of invite-a" <@invite-a> invited you to this channel.\nTopic: Ship 1.2\nEarlier messages (last 10 of 12; older ones with t3_channel_read):\n[3] "Title of invite-a" <@invite-a>: note 3\n',
      );
      assert.include(text, "note 11\n[12] the user: Who checks the changelog?\n");
      assert.notInclude(text, "note 2\n");
      assert.notInclude(text, "after the invite");
      const [entry] = yield* channels.pendingDelivery(member("invite-b"));
      assert.deepStrictEqual([entry?.lastReadSeq, entry?.invitedBy], [12, null]);

      yield* reactor.recheck(member("invite-b"));
      yield* reactor.drain;
      assert.strictEqual(sentTo("invite-b").length, 1);
    }),
  );

  it.effect("a reply reaches only its thread's watchers; the others' markers pass over it", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll, markerOf } = yield* setUp([
        "rep-a",
        "rep-b",
        "rep-c",
        "rep-d",
      ]);
      const root = yield* channels.post(agent("rep-a"), {
        channel,
        text: "Should invoice numbers stay per-year?\nThey reset in January. <@rep-b>",
      });
      yield* deliverAll;
      sends.length = 0;
      // rep-c settles, rep-d works: neither watches. rep-b (mentioned) settles, rep-a (author) works.
      threadStates.set("rep-a", { runtimeMode: "full-access", working: true });
      threadStates.set("rep-b", { runtimeMode: "full-access", working: false, settled: true });
      threadStates.set("rep-c", { runtimeMode: "full-access", working: false, settled: true });
      threadStates.set("rep-d", { runtimeMode: "full-access", working: false });
      const reply = yield* channels.post(user, {
        channel,
        text: "Keep them per-year.",
        replyTo: root.message.id,
      });
      yield* deliverAll;
      // The settled watcher wakes; the working one is not steered; non-watchers get nothing.
      const [toB] = sentTo("rep-b");
      assert.include(
        toB?.text ?? "",
        `[${reply.message.seq}] the user ↳ reply to [${root.message.seq}] "Should invoice numbers stay per-year?": Keep them per-year.`,
      );
      assert.notInclude(toB?.text ?? "", "earlier context");
      assert.strictEqual(sentTo("rep-a").length, 0);
      assert.strictEqual(sentTo("rep-c").length, 0);
      assert.strictEqual(sentTo("rep-d").length, 0);
      // A non-watcher's marker moves past the reply it will never be sent.
      assert.strictEqual(yield* markerOf("rep-c"), reply.message.seq);
      assert.strictEqual(yield* markerOf("rep-d"), reply.message.seq);
      assert.strictEqual(yield* markerOf("rep-a"), root.message.seq);

      // When the author stops working, the reply arrives in its batch.
      threadStates.set("rep-a", { runtimeMode: "full-access", working: false });
      yield* deliverAll;
      assert.include(sentTo("rep-a")[0]?.text ?? "", "↳ reply to [");
      assert.strictEqual(yield* markerOf("rep-a"), reply.message.seq);

      // A mention in a reply steers a working member and shows it the thread so far.
      sends.length = 0;
      threadStates.set("rep-d", { runtimeMode: "full-access", working: true });
      const mention = yield* channels.post(agent("rep-b"), {
        channel,
        text: "<@rep-d> can you check the reset job?",
        replyTo: reply.message.id,
      });
      yield* deliverAll;
      const [toD] = sentTo("rep-d");
      assert.strictEqual(toD?.mode, "auto");
      const text = toD?.text ?? "";
      assert.include(text, `You now follow the thread of [${root.message.seq}]`);
      assert.include(text, "Should invoice numbers stay per-year?\n  They reset in January.");
      assert.include(text, `[${reply.message.seq}] the user ↳ reply to`);
      assert.include(text, `New:\n[${mention.message.seq}]`);
      assert.isBelow(text.indexOf("Keep them per-year."), text.indexOf("New:"));
      assert.strictEqual(sentTo("rep-c").length, 0);

      // rep-d now watches: a later unmentioned reply reaches it once it stops working.
      threadStates.set("rep-d", { runtimeMode: "full-access", working: false });
      sends.length = 0;
      yield* channels.post(user, { channel, text: "Thanks all.", replyTo: root.message.id });
      yield* deliverAll;
      assert.include(sentTo("rep-d")[0]?.text ?? "", "Thanks all.");
      assert.notInclude(sentTo("rep-d")[0]?.text ?? "", "You now follow");
      assert.strictEqual(sentTo("rep-c").length, 0);
    }),
  );

  it.effect("a new watcher gets the most recent replies of a long thread and the count left", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll } = yield* setUp(["long-a", "long-b"]);
      const root = yield* channels.post(user, { channel, text: "Release checklist" });
      for (let index = 1; index <= 13; index++) {
        yield* channels.post(user, { channel, text: `item ${index}`, replyTo: root.message.id });
      }
      yield* deliverAll;
      sends.length = 0;
      yield* channels.post(user, {
        channel,
        text: "<@long-b> please own the last item",
        replyTo: root.message.id,
      });
      yield* deliverAll;
      const text = sentTo("long-b")[0]?.text ?? "";
      assert.include(text, "the user: Release checklist");
      assert.include(
        text,
        "(3 earlier replies left out; t3_channel_read with `thread: 1` shows them.)",
      );
      assert.notInclude(text, "item 3\n");
      assert.include(text, "item 4\n");
      assert.include(text, "item 13\n");
    }),
  );

  it.effect("a tag reaches a working member with the context before it; the rest waits", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll, markerOf } = yield* setUp(["tag-a", "tag-b"]);
      threadStates.set("tag-b", { runtimeMode: "full-access", working: true });

      yield* channels.post(user, { channel, text: "Which branch?" });
      yield* channels.post(agent("tag-a"), { channel, text: "CI is red." });
      yield* deliverAll;
      assert.strictEqual(sentTo("tag-b").length, 0);
      // The author is idle but receives nothing of its own; the user's message reaches it.
      const [toAuthor] = sentTo("tag-a");
      assert.include(toAuthor?.text ?? "", "the user: Which branch?");
      assert.notInclude(toAuthor?.text ?? "", "CI is red.");

      const tagged = yield* channels.post(agent("tag-a"), {
        channel,
        text: "@tag-b Please look at CI.",
      });
      yield* channels.post(user, { channel, text: "after the tag" });
      yield* deliverAll;
      const [toWorking] = sentTo("tag-b");
      assert.strictEqual(toWorking?.mode, "auto");
      assert.include(toWorking?.text ?? "", "Which branch?");
      assert.include(toWorking?.text ?? "", '"Title of tag-a" <@tag-a>: <@you> Please look');
      assert.include(toWorking?.text ?? "", 'Members: the user, you, "Title of tag-a" <@tag-a>.');
      assert.notInclude(toWorking?.text ?? "", "after the tag");
      assert.strictEqual(yield* markerOf("tag-b"), tagged.message.seq);
      assert.deepStrictEqual(toWorking?.channelDelivery?.channels, [
        { ...channel, throughSeq: tagged.message.seq },
      ]);
    }),
  );

  it.effect("untagged messages wait for work to end and arrive as one batch per member", () =>
    Effect.gen(function* () {
      const first = yield* setUp(["batch-a", "batch-b"]);
      const second = yield* setUp(["batch-c", "batch-b"]);
      threadStates.set("batch-b", { runtimeMode: "full-access", working: true });

      yield* first.channels.post(agent("batch-a"), {
        channel: first.channel,
        text: "one",
      });
      yield* second.channels.post(user, { channel: second.channel, text: "two" });
      yield* second.channels.post(user, {
        channel: second.channel,
        text: "four",
        via: "Claude Code",
      });
      yield* first.channels.post(agent("batch-a"), {
        channel: first.channel,
        text: "three",
      });
      yield* first.reactor.recheck(member("batch-b"));
      yield* first.reactor.drain;
      assert.strictEqual(sentTo("batch-b").length, 0);

      threadStates.set("batch-b", { runtimeMode: "full-access", working: false });
      yield* first.reactor.recheck(member("batch-b"));
      yield* first.reactor.drain;
      const batches = sentTo("batch-b");
      assert.strictEqual(batches.length, 1);
      const text = batches[0]?.text ?? "";
      assert.match(
        text,
        new RegExp(
          `#room-batch-a \\(${first.channel.channelId}\\)\\nMembers: [^\\n]+\\n\\[1\\] "Title of batch-a" <@batch-a>: one\\n\\[2\\] "Title of batch-a" <@batch-a>: three\\n`,
        ),
      );
      assert.match(
        text,
        new RegExp(
          `#room-batch-c \\(${second.channel.channelId}\\)\\nMembers: [^\\n]+\\n\\[1\\] the user: two\\n\\[2\\] the user \\(via Claude Code\\): four\\n`,
        ),
      );
      assert.include(text, "Reply in the channel if a message is for you");
      assert.deepStrictEqual(
        [yield* first.markerOf("batch-b"), yield* second.markerOf("batch-b")],
        [2, 2],
      );
    }),
  );

  it.effect("a settled member is woken by a tag, not by untagged messages", () =>
    Effect.gen(function* () {
      const { channels, reactor, channel, markerOf } = yield* setUp(["settled-a", "settled-b"]);
      threadStates.set("settled-b", { runtimeMode: "full-access", working: false, settled: true });
      const markerBefore = yield* markerOf("settled-b");

      yield* channels.post(user, { channel, text: "for your information" });
      yield* reactor.recheck(member("settled-b"));
      yield* reactor.drain;
      assert.strictEqual(sentTo("settled-b").length, 0);
      assert.strictEqual(yield* markerOf("settled-b"), markerBefore);

      yield* channels.post(agent("settled-a"), {
        channel,
        text: "<@settled-b> please check",
      });
      yield* reactor.recheck(member("settled-b"));
      yield* reactor.drain;
      const text = sentTo("settled-b")[0]?.text ?? "";
      assert.include(text, "for your information");
      assert.include(text, "please check");
      assert.strictEqual(yield* markerOf("settled-b"), (markerBefore ?? 0) + 2);
    }),
  );

  it.effect("<@here> skips a settled member and reaches a working one at once", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll } = yield* setUp(["here-a", "here-b", "here-c"]);
      threadStates.set("here-b", { runtimeMode: "full-access", working: false, settled: true });
      threadStates.set("here-c", { runtimeMode: "full-access", working: true });

      const here = yield* channels.post(agent("here-a"), { channel, text: "@here CI is red." });
      assert.strictEqual(here.message.text, "<@here> CI is red.");
      assert.deepStrictEqual(here.message.tags, [user, agent("here-c")]);
      yield* deliverAll;
      assert.strictEqual(sentTo("here-b").length, 0);
      assert.include(sentTo("here-c")[0]?.text ?? "", "<@here> CI is red.");

      yield* channels.post(agent("here-a"), { channel, text: "@channel Fixed." });
      yield* deliverAll;
      assert.include(sentTo("here-b")[0]?.text ?? "", "<@channel> Fixed.");
    }),
  );

  it.effect("a held channel delivers nothing until the user releases it", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll } = yield* setUp(["hold-a", "hold-b"]);
      threadStates.set("hold-a", { runtimeMode: "full-access", working: true });
      threadStates.set("hold-b", { runtimeMode: "full-access", working: true });
      for (let index = 0; index < 20; index++) {
        yield* channels.post(agent(index % 2 === 0 ? "hold-a" : "hold-b"), {
          channel,
          text: `<@${index % 2 === 0 ? "hold-b" : "hold-a"}> reply ${index}`,
        });
      }
      yield* deliverAll;
      yield* channels.post(agent("hold-a"), { channel, text: "<@hold-b> held" });
      threadStates.set("hold-b", { runtimeMode: "full-access", working: false });
      yield* deliverAll;
      assert.strictEqual(sends.length, 0);

      yield* channels.releaseHold(channel);
      yield* deliverAll;
      // The idle member gets everything at once; the working one only up to its last tag.
      const [toIdle] = sentTo("hold-b");
      assert.strictEqual(sentTo("hold-b").length, 1);
      assert.include(toIdle?.text ?? "", "reply 0");
      assert.include(toIdle?.text ?? "", "held");
      assert.strictEqual(sentTo("hold-a").length, 1);
      assert.notInclude(sentTo("hold-a")[0]?.text ?? "", "held");
    }),
  );

  it.effect("a reaction reaches only its message's author, wakes it when settled, and once", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll } = yield* setUp(["react-a", "react-b", "react-c"]);
      const asked = yield* channels.post(agent("react-a"), { channel, text: "May I merge?" });
      yield* deliverAll;
      sends.length = 0;
      threadStates.set("react-a", { runtimeMode: "full-access", working: false, settled: true });

      const message = asked.message.id;
      yield* channels.react(user, { channel, message, kind: "thumbs_up" });
      yield* channels.react(agent("react-c"), { channel, message, kind: "check" });
      yield* channels.react(agent("react-a"), { channel, message, kind: "check" });
      yield* deliverAll;
      assert.deepStrictEqual([sentTo("react-b").length, sentTo("react-c").length], [0, 0]);
      const [toAuthor] = sentTo("react-a");
      assert.strictEqual(sentTo("react-a").length, 1);
      assert.include(
        toAuthor?.text ?? "",
        `the user reacted thumbs_up to your message (${message}): "May I merge?"\n"Title of react-c" <@react-c> reacted check to your message (${message}): "May I merge?"`,
      );
      assert.notInclude(toAuthor?.text ?? "", "you reacted");

      yield* deliverAll;
      yield* channels.react(user, { channel, message, kind: "thumbs_up", remove: true });
      yield* deliverAll;
      assert.strictEqual(sends.length, 1);

      // Its own reaction alone is nothing to tell the author.
      yield* channels.react(agent("react-a"), { channel, message, kind: "thumbs_down" });
      yield* deliverAll;
      assert.strictEqual(sends.length, 1);
    }),
  );

  it.effect("a reaction never steers a working author and a retry does not repeat it", () =>
    Effect.gen(function* () {
      const { channels, reactor, channel, deliverAll } = yield* setUp(["steer-a", "steer-b"]);
      const asked = yield* channels.post(agent("steer-a"), {
        channel,
        text: `${"x".repeat(100)} and more`,
      });
      yield* deliverAll;
      sends.length = 0;
      threadStates.set("steer-a", { runtimeMode: "full-access", working: true });

      yield* channels.react(agent("steer-b"), {
        channel,
        message: asked.message.id,
        kind: "check",
      });
      yield* channels.post(user, { channel, text: "<@steer-a> status?" });
      yield* deliverAll;
      const [tagged] = sentTo("steer-a");
      assert.include(tagged?.text ?? "", "<@you> status?");
      assert.notInclude(tagged?.text ?? "", "reacted");

      threadStates.set("steer-a", { runtimeMode: "full-access", working: false });
      crashAfterNextSend = true;
      yield* reactor.recheck(member("steer-a"));
      yield* reactor.drain;
      yield* deliverAll;
      const delivered = sentTo("steer-a");
      assert.strictEqual(delivered.length, 2);
      assert.include(
        delivered[1]?.text ?? "",
        `"Title of steer-b" <@steer-b> reacted check to your message (${asked.message.id}): "${"x".repeat(80)}…"`,
      );
      assert.isAbove(delivered[1]?.channelDelivery?.channels[0]?.reactionsThrough ?? 0, 0);
      const [pending] = yield* channels.pendingDelivery(member("steer-a"));
      assert.deepStrictEqual(pending?.reactions, []);
    }),
  );

  it.effect("reactions count toward the fuse and wait while the channel is held", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll } = yield* setUp(["fuse-a", "fuse-b"]);
      threadStates.set("fuse-a", { runtimeMode: "full-access", working: true });
      threadStates.set("fuse-b", { runtimeMode: "full-access", working: true });
      const first = yield* channels.post(agent("fuse-a"), { channel, text: "start" });
      const postAs = (threadId: string, count: number) =>
        Effect.forEach(Array.from({ length: count }), () =>
          channels.post(agent(threadId), { channel, text: "reply" }),
        );
      yield* postAs("fuse-b", 18);
      yield* channels.react(user, { channel, message: first.message.id, kind: "thumbs_up" });
      const afterUser = yield* postAs("fuse-b", 19);
      assert.isFalse(afterUser.at(-1)?.deliveryHeld);
      yield* channels.react(agent("fuse-b"), { channel, message: first.message.id, kind: "check" });
      const [held] = yield* postAs("fuse-b", 1);
      assert.isTrue(held?.deliveryHeld);

      threadStates.set("fuse-a", { runtimeMode: "full-access", working: false });
      yield* deliverAll;
      assert.strictEqual(sentTo("fuse-a").length, 0);
      yield* channels.releaseHold(channel);
      yield* deliverAll;
      assert.include(sentTo("fuse-a")[0]?.text ?? "", "reacted check to your message");
    }),
  );

  it.effect("a pin wakes no one and does not count toward the fuse", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll } = yield* setUp(["pin-a", "pin-b"]);
      // Pinned when posted, it arrives as the plain message it is.
      const asked = yield* channels.post(agent("pin-a"), {
        channel,
        text: "<@user> Which region?",
        pin: true,
      });
      yield* deliverAll;
      assert.strictEqual(sentTo("pin-b").length, 1);
      assert.include(sentTo("pin-b")[0]?.text ?? "", "Which region?");
      sends.length = 0;

      yield* channels.pinMessage(agent("pin-b"), {
        channel,
        message: asked.message.seq,
        pinned: false,
      });
      yield* channels.pinMessage(user, { channel, message: asked.message.id, pinned: true });
      yield* deliverAll;
      assert.deepStrictEqual(sends, []);

      const postAs = (threadId: string, count: number) =>
        Effect.forEach(Array.from({ length: count }), () =>
          channels.post(agent(threadId), { channel, text: "reply" }),
        );
      const replies = yield* postAs("pin-a", 18);
      for (const reply of replies) {
        yield* channels.pinMessage(agent("pin-b"), {
          channel,
          message: reply.message.id,
          pinned: true,
        });
      }
      const [shell] = yield* channels.memberChannels(member("pin-a"));
      assert.isFalse(shell?.shell.deliveryHeld);
      const [last] = yield* postAs("pin-a", 1);
      assert.isTrue(last?.deliveryHeld);
    }),
  );

  it.effect("a retry after a crash replays the committed delivery instead of sending again", () =>
    Effect.gen(function* () {
      const { channels, channel, reactor, markerOf } = yield* setUp(["retry-a", "retry-b"]);
      const posted = yield* channels.post(user, { channel, text: "deploy?" });
      crashAfterNextSend = true;
      yield* reactor.recheck(member("retry-b"));
      yield* reactor.drain;
      assert.strictEqual(sentTo("retry-b").length, 1);
      assert.strictEqual(yield* markerOf("retry-b"), 0);

      yield* channels.post(user, { channel, text: "anyone?" });
      yield* reactor.recheck(member("retry-b"));
      yield* reactor.drain;
      // The replay moved the marker through what the first attempt delivered; then the rest.
      const delivered = sentTo("retry-b");
      assert.strictEqual(delivered.length, 2);
      assert.notInclude(delivered[1]?.text ?? "", "deploy?");
      assert.include(delivered[1]?.text ?? "", "anyone?");
      assert.strictEqual(yield* markerOf("retry-b"), posted.message.seq + 1);
    }),
  );

  it.effect("each member receives its own copies of a message's files, the same on a retry", () =>
    Effect.gen(function* () {
      const { channels, channel, reactor } = yield* setUp(["files-a", "files-b"]);
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const posted = yield* channels.post(user, {
        channel,
        text: "The plan",
        attachments: [yield* stageUpload("plan.png")],
      });
      const [stored] = posted.message.attachments ?? [];
      assert(stored !== undefined);
      assert.strictEqual(
        parseThreadSegmentFromAttachmentId(stored.id),
        channel.channelId.replace(":", "-"),
      );
      crashAfterNextSend = true;
      yield* reactor.recheck(member("files-b"));
      yield* reactor.drain;
      yield* reactor.recheck(member("files-b"));
      yield* reactor.drain;
      yield* reactor.recheck(member("files-a"));
      yield* reactor.drain;

      const [toB] = sentTo("files-b");
      const [toA] = sentTo("files-a");
      assert.include(
        toB?.text ?? "",
        'the user: The plan\n  Attached (with this message): "plan.png".',
      );
      const copies = [toA?.attachments[0], toB?.attachments[0]];
      assert.deepStrictEqual(
        copies.map((copy) => copy && parseThreadSegmentFromAttachmentId(copy.id)),
        ["files-a", "files-b"],
      );
      for (const copy of copies) {
        assert.isTrue(NodeFS.existsSync(NodePath.join(attachmentsDir, `${copy?.id}.png`)));
      }
      // The crash left one copy, which the replayed delivery kept.
      assert.strictEqual(
        NodeFS.readdirSync(attachmentsDir).filter((entry) => entry.startsWith("files-b-")).length,
        1,
      );

      yield* channels.delete(channel);
      assert.isFalse(NodeFS.existsSync(NodePath.join(attachmentsDir, `${stored.id}.png`)));
      assert.isTrue(NodeFS.existsSync(NodePath.join(attachmentsDir, `${copies[1]?.id}.png`)));
    }),
  );

  it.effect("a member that changes mode or is deleted leaves its channels", () =>
    Effect.gen(function* () {
      const { channels, channel, reactor, markerOf } = yield* setUp(["mode-a", "mode-b", "mode-c"]);
      threadStates.set("mode-b", { runtimeMode: "auto", working: false });
      threadStates.set("mode-c", { runtimeMode: "full-access", working: false, deleted: true });
      yield* channels.post(user, { channel, text: "<@mode-b> secret" });
      yield* reactor.recheck(member("mode-b"));
      yield* reactor.recheck(member("mode-c"));
      yield* reactor.drain;
      assert.strictEqual(sentTo("mode-b").length, 0);
      assert.isUndefined(yield* markerOf("mode-b"));
      assert.isUndefined(yield* markerOf("mode-c"));
      const refs = yield* channels.memberRefs(channel.channelId);
      assert.deepStrictEqual(
        refs.map((ref) => ref.threadId),
        ["mode-a"],
      );
    }),
  );

  it.effect(
    "of members answering the same question, the later ones get the earlier answers back",
    () =>
      Effect.gen(function* () {
        const { channels, channel, deliverAll, markerOf } = yield* setUp([
          "race-a",
          "race-b",
          "race-c",
        ]);
        const question = yield* channels.post(user, { channel, text: "Which port?" });
        yield* deliverAll;
        for (const threadId of ["race-a", "race-b", "race-c"]) {
          threadStates.set(threadId, { runtimeMode: "full-access", working: true });
        }
        sends.length = 0;
        const answer = (threadId: string, text: string) =>
          channels.memberPost(member(threadId), { channel, text });

        const first = yield* answer("race-a", "5173.");
        assert.isFalse("notPosted" in first);
        const second = yield* answer("race-b", "It is 5173.");
        const third = yield* answer("race-c", "Port 5173.");
        assert.isTrue("notPosted" in second && "notPosted" in third);
        if (!("notPosted" in second) || "notPosted" in first) return;
        assert.deepStrictEqual(
          second.messages.map((message) => message.text),
          ["5173."],
        );
        assert.strictEqual(
          Reactor.channelMessageLine(
            member("race-b"),
            second.messages[0]!,
            { threads: second.threads, named: second.members },
            false,
          ),
          `[${first.message.seq}] "Title of race-a" <@race-a>: 5173.`,
        );
        assert.strictEqual(yield* markerOf("race-b"), first.message.seq);

        // Nothing new since its bounce: the same post goes through.
        const retried = yield* answer("race-b", "It is 5173.");
        assert.isFalse("notPosted" in retried);
        // Someone posted after its bounce: it comes back again, with only that.
        const again = yield* answer("race-c", "Port 5173.");
        assert.deepStrictEqual(
          "notPosted" in again ? again.messages.map((message) => message.text) : [],
          ["It is 5173."],
        );
        assert.isFalse("notPosted" in (yield* answer("race-c", "Port 5173.")));

        // What came back is never delivered again; the rest arrives as usual.
        for (const threadId of ["race-a", "race-b", "race-c"]) {
          threadStates.set(threadId, { runtimeMode: "full-access", working: false });
        }
        yield* deliverAll;
        assert.notInclude(sentTo("race-b")[0]?.text ?? "", "<@race-a>: 5173.");
        assert.strictEqual(sentTo("race-c").length, 0);
        assert.include(sentTo("race-b")[0]?.text ?? "", "Port 5173.");
        assert.include(sentTo("race-a")[0]?.text ?? "", "It is 5173.");
        assert.include(sentTo("race-a")[0]?.text ?? "", "Port 5173.");
        assert.notInclude(sentTo("race-a")[0]?.text ?? "", question.message.text);
      }),
  );

  it.effect("a post comes back for unseen messages in its thread, and answers outside it", () =>
    Effect.gen(function* () {
      const { channels, channel, deliverAll, markerOf } = yield* setUp(["scope-a", "scope-b"]);
      const invoices = yield* channels.post(user, { channel, text: "Invoice numbering?" });
      const deploys = yield* channels.post(user, { channel, text: "Deploy on Friday?" });
      yield* deliverAll;
      threadStates.set("scope-a", { runtimeMode: "full-access", working: true });
      const texts = (result: Channels.ArrivedWhilePosting | object) =>
        "notPosted" in result ? result.messages.map((message) => message.text) : [];
      const reply = (text: string) =>
        channels.memberPost(member("scope-a"), { channel, text, replyTo: invoices.message.seq });
      const topLevel = (text: string) => channels.memberPost(member("scope-a"), { channel, text });

      // A reply in a thread it does not follow holds back neither a reply nor a new topic.
      yield* channels.post(user, { channel, text: "Friday works.", replyTo: deploys.message.id });
      assert.isFalse("notPosted" in (yield* reply("Per year.")));

      // A top-level message after the root is likely an answer to it: the reply comes back.
      const answer = yield* channels.post(agent("scope-b"), { channel, text: "Per month." });
      assert.deepStrictEqual(texts(yield* reply("Per year, I said.")), ["Per month."]);
      assert.strictEqual(yield* markerOf("scope-a"), answer.message.seq);

      // A reply in a thread it follows holds back a new topic.
      const inThread = yield* channels.post(agent("scope-b"), {
        channel,
        text: "Per month, finance asked.",
        replyTo: invoices.message.id,
      });
      assert.deepStrictEqual(texts(yield* topLevel("Unrelated: CI is green.")), [
        "Per month, finance asked.",
      ]);
      assert.strictEqual(yield* markerOf("scope-a"), inThread.message.seq);
      yield* channels.post(user, { channel, text: "Or Monday.", replyTo: deploys.message.id });
      assert.isFalse("notPosted" in (yield* topLevel("Unrelated: CI is green.")));
    }),
  );

  it.effect("a pending mention comes back with the post and is not sent again", () =>
    Effect.gen(function* () {
      const { channels, channel, reactor, markerOf } = yield* setUp(["tagp-a", "tagp-b"]);
      threadStates.set("tagp-b", { runtimeMode: "full-access", working: true });
      const mention = yield* channels.post(agent("tagp-a"), {
        channel,
        text: "<@tagp-b> is the cache warm?",
      });
      const back = yield* channels.memberPost(member("tagp-b"), { channel, text: "Deploying." });
      assert.deepStrictEqual(
        "notPosted" in back ? back.messages.map((message) => message.text) : [],
        ["<@tagp-b> is the cache warm?"],
      );
      assert.strictEqual(yield* markerOf("tagp-b"), mention.message.seq);
      yield* reactor.recheck(member("tagp-b"));
      yield* reactor.drain;
      assert.strictEqual(sentTo("tagp-b").length, 0);
    }),
  );

  it.effect("a mention already on its way still comes back, and is never lost", () =>
    Effect.gen(function* () {
      const { channels, channel, reactor, markerOf } = yield* setUp(["tagf-a", "tagf-b"]);
      threadStates.set("tagf-b", { runtimeMode: "full-access", working: true });
      const mention = yield* channels.post(agent("tagf-a"), {
        channel,
        text: "<@tagf-b> stop the deploy",
      });
      // Dispatched to the thread, but its read marker has not moved yet.
      crashAfterNextSend = true;
      yield* reactor.recheck(member("tagf-b"));
      yield* reactor.drain;
      assert.include(sentTo("tagf-b")[0]?.text ?? "", "stop the deploy");
      assert.strictEqual(yield* markerOf("tagf-b"), mention.message.seq - 1);

      // The bounce may repeat it: a duplicate is accepted, a loss is not.
      const back = yield* channels.memberPost(member("tagf-b"), { channel, text: "Deployed." });
      assert.isTrue("notPosted" in back);
      yield* reactor.recheck(member("tagf-b"));
      yield* reactor.drain;
      assert.strictEqual(yield* markerOf("tagf-b"), mention.message.seq);
      const [entry] = yield* channels.pendingDelivery(member("tagf-b"));
      assert.deepStrictEqual(entry?.messages, []);
    }),
  );

  it.effect("a post that comes back counts nothing toward the fuse; a held channel takes it", () =>
    Effect.gen(function* () {
      const { channels, channel } = yield* setUp(["fuse-a", "fuse-b", "fuse-c"]);
      for (let index = 0; index < 19; index++) {
        yield* channels.memberPost(member("fuse-a"), { channel, text: `step ${index}` });
      }
      const back = yield* channels.memberPost(member("fuse-b"), { channel, text: "done" });
      assert.isTrue("notPosted" in back);
      const shell = (yield* channels.list()).find((entry) => entry.channelId === channel.channelId);
      assert.isFalse(shell?.deliveryHeld);
      const twentieth = yield* channels.memberPost(member("fuse-b"), { channel, text: "done" });
      assert.isTrue(!("notPosted" in twentieth) && twentieth.deliveryHeld);
      // While held, nothing is delivered, so nothing comes back either.
      const held = yield* channels.memberPost(member("fuse-c"), { channel, text: "me too" });
      assert.isFalse("notPosted" in held);
    }),
  );
});

it("the members line names the others with their mention tokens, capped in large channels", () => {
  const reader = member("line-me");
  const titled = (threadId: string) => ({ threadId: ThreadId.make(threadId), title: threadId });
  assert.strictEqual(
    Reactor.channelMembersLine(reader, [titled("line-me")]),
    "Members: the user and you.",
  );
  assert.strictEqual(
    Reactor.channelMembersLine(reader, [titled("line-me"), titled("schema")]),
    'Members: the user, you, "schema" <@schema>.',
  );
  const many = Array.from({ length: 39 }, (_, index) => titled(`agent-${index}`));
  const line = Reactor.channelMembersLine(reader, [titled("line-me"), ...many]);
  assert.include(line, '"agent-9" <@agent-9>, and 29 more (41 members).');
  assert.notInclude(line, "agent-10");
});

it("a quote reads as the quoted message's seq, author and words, then the comment", () => {
  const quote = (threadId: string) =>
    formatChannelQuote({
      seq: 12,
      author: { kind: "thread", threadId },
      name: "Old title",
      text: "Keep them\nper-year.",
    });
  const message = {
    id: ChannelMessageId.make("quote-message"),
    seq: 31,
    author: { kind: "user" as const },
    text: `${quote("line-analyst")}\n\nAgreed.\n\n${quote("line-me")}`,
    tags: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  assert.strictEqual(
    Reactor.channelMessageLine(
      member("line-me"),
      message,
      {
        threads: new Map(),
        named: [{ threadId: ThreadId.make("line-analyst"), title: "Analyst" }],
      },
      true,
    ),
    '[31] the user: > [12] "Analyst" <@line-analyst>: "Keep them\\nper-year."\n  Agreed.\n  \n  > [12] you: "Keep them\\nper-year."',
  );
});
