import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChannelRef } from "@t3tools/contracts/channel";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Channels from "./ChannelService.ts";

const environmentId = EnvironmentId.make("environment-local");
const threadModes: Record<string, RuntimeMode> = {
  "thread-full-a": "full-access",
  "thread-full-b": "full-access",
  "thread-auto": "auto",
  "thread-full-c": "full-access",
};
const agent = (threadId: string) => ({
  kind: "agent" as const,
  environmentId,
  threadId: ThreadId.make(threadId),
});
const member = (threadId: string) => ({ environmentId, threadId: ThreadId.make(threadId) });
const user = { kind: "user" as const };

const layer = Channels.layerMemory.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeCrypto.layerSecureRandom,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        getThreadShell: (threadId: ThreadId) =>
          Effect.succeed(
            threadModes[threadId] === undefined
              ? null
              : ({
                  id: threadId,
                  title: `Title of ${threadId}`,
                  runtimeMode: threadModes[threadId],
                } as unknown as OrchestrationV2ThreadShell),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    ),
  ),
);

const shellOf = (channel: ChannelRef) =>
  Effect.gen(function* () {
    const channels = yield* Channels.ChannelService;
    const [first] = yield* channels.subscribeChannels().pipe(Stream.take(1), Stream.runCollect);
    assert(first?.type === "snapshot");
    const shell = first.channels.find((candidate) => candidate.channelId === channel.channelId);
    assert(shell !== undefined);
    return shell;
  });

it.layer(layer)("ChannelService", (it) => {
  it.effect("keeps members to the channel's mode and counts the user's unread messages", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* channels.create(user, {
        ownerEnvironmentId: environmentId,
        name: "release",
        description: "Ship 1.2",
        permissionLevel: "full-access",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };

      yield* channels.inviteMember(user, { channel, member: member("thread-full-a") });
      const refused = yield* channels
        .inviteMember(agent("thread-full-a"), { channel, member: member("thread-auto") })
        .pipe(Effect.flip);
      assert.include(refused.message, "exactly the channel's mode");
      const outsider = yield* channels
        .post(agent("thread-auto"), { channel, text: "hi" })
        .pipe(Effect.flip);
      assert.include(outsider.message, "Only members");
      const nonMember = yield* channels.post(agent("thread-full-a"), {
        channel,
        text: "hi <@thread-full-b>",
      });
      assert.deepStrictEqual(
        [nonMember.message.text, nonMember.message.tags],
        ["hi <@thread-full-b>", []],
      );
      yield* channels.markRead({ channel });

      const question = yield* channels.post(agent("thread-full-a"), {
        channel,
        text: "@user Which branch?",
      });
      assert.deepStrictEqual(
        [question.message.text, question.message.tags],
        ["<@user> Which branch?", [user]],
      );
      yield* channels.post(agent("thread-full-a"), { channel, text: "Tests pass." });
      const unread = yield* shellOf(channel);
      assert.deepStrictEqual(
        [unread.memberCount, unread.unreadCount, unread.unreadTagCount],
        [1, 2, 1],
      );

      // A muted channel still reports its unread tags; the client decides what to show.
      yield* channels.setMuted(channel, true);
      assert.strictEqual((yield* shellOf(channel)).unreadTagCount, 1);
      yield* channels.markRead({ channel });
      const read = yield* shellOf(channel);
      assert.deepStrictEqual([read.muted, read.unreadCount, read.unreadTagCount], [true, 0, 0]);

      const notAuthor = yield* channels
        .amend(user, { channel, messageId: question.message.id, text: "x" })
        .pipe(Effect.flip);
      assert.include(notAuthor.message, "Only the author");
      const amended = yield* channels.amend(agent("thread-full-a"), {
        channel,
        messageId: question.message.id,
        text: "Answered above, no need.",
      });
      assert.strictEqual(amended.text, "<@user> Which branch?");
      assert.strictEqual(amended.amendment?.text, "Answered above, no need.");
      assert.deepStrictEqual(amended.tags, []);
      const reasked = yield* channels.amend(agent("thread-full-a"), {
        channel,
        messageId: question.message.id,
        text: "@channel Which branch, main or next?",
      });
      assert.deepStrictEqual(
        [reasked.amendment?.text, reasked.tags],
        ["<@channel> Which branch, main or next?", [user]],
      );

      const own = yield* channels.create(agent("thread-auto"), {
        ownerEnvironmentId: environmentId,
        name: "auto work",
        description: "",
      });
      assert.deepStrictEqual([own.permissionLevel, own.memberCount], ["auto", 1]);

      const foreign = yield* channels
        .post(user, {
          channel: { ...channel, ownerEnvironmentId: EnvironmentId.make("environment-peer") },
          text: "hi",
        })
        .pipe(Effect.flip);
      assert.include(foreign.message, "No channel has id");
    }),
  );

  it.effect(
    "holds delivery after 20 agent messages in a row until the user posts or releases it",
    () =>
      Effect.gen(function* () {
        const channels = yield* Channels.ChannelService;
        const created = yield* channels.create(agent("thread-full-a"), {
          ownerEnvironmentId: environmentId,
          name: "storm",
          description: "",
        });
        const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
        yield* channels.inviteMember(agent("thread-full-a"), {
          channel,
          member: member("thread-full-b"),
        });
        const postAs = (threadId: string, count: number) =>
          Effect.forEach(Array.from({ length: count }), () =>
            channels.post(agent(threadId), { channel, text: "reply" }),
          );

        const subscribed = yield* Deferred.make<void>();
        const holdEvents = yield* channels.subscribeChannel(channel).pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.filter((event) => event.type === "hold.changed"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);

        const beforeReset = yield* postAs("thread-full-a", 19);
        assert.isFalse(beforeReset.at(-1)?.deliveryHeld);
        yield* channels.post(user, { channel, text: "Keep it short." });
        // An outside app posts as the user, but counts like an agent: it could loop with them.
        yield* channels.post(user, { channel, text: "On it.", via: "Claude Code" });
        const afterReset = yield* postAs("thread-full-b", 18);
        assert.isFalse(afterReset.at(-1)?.deliveryHeld);
        const [tripped] = yield* postAs("thread-full-a", 1);
        assert.isTrue(tripped?.deliveryHeld);
        const [stillPosted] = yield* postAs("thread-full-b", 1);
        assert.isTrue(stillPosted?.deliveryHeld);
        assert.isTrue((yield* shellOf(channel)).deliveryHeld);

        // An outside app's post leaves the hold; a message the user types releases it.
        const viaApp = yield* channels.post(user, { channel, text: "Noted.", via: "Claude Code" });
        assert.isTrue(viaApp.deliveryHeld);
        const typed = yield* channels.post(user, { channel, text: "Stop, the lead sums up." });
        assert.isFalse(typed.deliveryHeld);
        assert.isFalse((yield* shellOf(channel)).deliveryHeld);
        assert.deepStrictEqual(
          [...(yield* Fiber.join(holdEvents))],
          [
            { type: "hold.changed", deliveryHeld: true },
            { type: "hold.changed", deliveryHeld: false },
          ],
        );
        // The button releases a channel held again without a word from the user.
        yield* postAs("thread-full-a", 20);
        assert.isTrue((yield* shellOf(channel)).deliveryHeld);
        yield* channels.releaseHold(channel);
        assert.isFalse((yield* shellOf(channel)).deliveryHeld);
      }),
  );

  it.effect("keeps replies one level deep, sends their roots along and counts them", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* channels.create(agent("thread-full-a"), {
        ownerEnvironmentId: environmentId,
        name: "replies",
        description: "",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      yield* channels.inviteMember(agent("thread-full-a"), {
        channel,
        member: member("thread-full-b"),
      });
      const root = yield* channels.post(user, { channel, text: "Per-year invoice numbers?" });
      yield* channels.markRead({ channel });
      const first = yield* channels.post(agent("thread-full-a"), {
        channel,
        text: "Yes, per-year.",
        replyTo: root.message.id,
      });
      // A reply to a reply, by id or by seq, belongs to the root.
      const second = yield* channels.post(agent("thread-full-b"), {
        channel,
        text: "Agreed.",
        replyTo: first.message.id,
      });
      const third = yield* channels.post(user, { channel, text: "Done.", replyTo: 3 });
      const thread = { id: root.message.id, seq: 1 };
      assert.deepStrictEqual(
        [first.message.replyTo, second.message.replyTo, third.message.replyTo],
        [thread, thread, thread],
      );
      // A reply without a mention marks the channel unread and tags no one.
      const shell = yield* shellOf(channel);
      assert.deepStrictEqual([shell.unreadCount, shell.unreadTagCount], [0, 0]);
      yield* channels.markRead({ channel, lastReadSeq: 1 });
      assert.deepStrictEqual(
        [(yield* shellOf(channel)).unreadCount, (yield* shellOf(channel)).unreadTagCount],
        [2, 0],
      );
      // Mark unread leaves the latest message by others unread and never moves the marker forward.
      yield* channels.markUnread(channel);
      assert.strictEqual((yield* shellOf(channel)).unreadCount, 2);
      yield* channels.markRead({ channel });
      yield* channels.markUnread(channel);
      assert.strictEqual((yield* shellOf(channel)).unreadCount, 1);

      // Agent replies trip the fuse like any agent message.
      for (let index = 0; index < 19; index++) {
        yield* channels.post(agent("thread-full-a"), { channel, text: "more", replyTo: 1 });
      }
      assert.isFalse((yield* shellOf(channel)).deliveryHeld);
      const tripped = yield* channels.post(agent("thread-full-b"), {
        channel,
        text: "even more",
        replyTo: 2,
      });
      assert.isTrue(tripped.deliveryHeld);
      yield* channels.releaseHold(channel);

      // A page that holds replies without their root brings the root along.
      for (let index = 0; index < 50; index++) {
        yield* channels.post(user, { channel, text: `filler ${index}` });
      }
      const late = yield* channels.post(user, { channel, text: "Late one.", replyTo: 1 });
      const page = yield* channels.history(channel, late.message.seq + 1);
      assert.isFalse(page.messages.some((message) => message.id === root.message.id));
      assert.deepStrictEqual(
        page.roots?.map((message) => message.id),
        [root.message.id],
      );

      // A withdrawn root takes no replies; its existing replies stay.
      yield* channels.amend(user, { channel, messageId: root.message.id, text: "" });
      const refused = yield* channels
        .post(user, { channel, text: "Still?", replyTo: first.message.id })
        .pipe(Effect.flip);
      assert.include(refused.message, "withdrawn");
    }),
  );

  it.effect("keeps one reaction of each kind per member and the user, grouped by kind", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* channels.create(agent("thread-full-a"), {
        ownerEnvironmentId: environmentId,
        name: "reactions",
        description: "",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      yield* channels.inviteMember(user, { channel, member: member("thread-full-b") });
      const posted = yield* channels.post(agent("thread-full-a"), { channel, text: "Merged?" });
      const message = posted.message.id;
      const reactionsNow = channels
        .history(channel, Number.MAX_SAFE_INTEGER)
        .pipe(Effect.map((page) => page.messages.at(-1)?.reactions));

      yield* channels.react(user, { channel, message, kind: "check" });
      yield* channels.react(user, { channel, message, kind: "check" });
      yield* channels.react(agent("thread-full-b"), {
        channel,
        message: posted.message.seq,
        kind: "check",
      });
      yield* channels.react(agent("thread-full-b"), { channel, message, kind: "thumbs_up" });
      const waiting = { delivered: false };
      assert.deepStrictEqual(yield* reactionsNow, [
        { kind: "thumbs_up", by: [{ ...agent("thread-full-b"), ...waiting }] },
        {
          kind: "check",
          by: [
            { ...user, ...waiting },
            { ...agent("thread-full-b"), ...waiting },
          ],
        },
      ]);

      // Delivering the reactions to the author marks them, and tells the channel's viewers.
      const subscribed = yield* Deferred.make<void>();
      const reached = yield* channels.subscribeChannel(channel).pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.filter((event) => event.type === "reactions.changed"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* channels.recordDelivery(member("thread-full-a"), [
        {
          channelId: created.channelId,
          throughSeq: posted.message.seq,
          invite: false,
          reactionsThrough: Number.MAX_SAFE_INTEGER,
        },
      ]);
      const delivered = { delivered: true };
      const afterDelivery = [
        { kind: "thumbs_up" as const, by: [{ ...agent("thread-full-b"), ...delivered }] },
        {
          kind: "check" as const,
          by: [
            { ...user, ...delivered },
            { ...agent("thread-full-b"), ...delivered },
          ],
        },
      ];
      assert.deepStrictEqual(yield* reactionsNow, afterDelivery);
      const [event] = yield* Fiber.join(reached);
      assert.deepStrictEqual(event?.type === "reactions.changed" && event.reactions, afterDelivery);

      const outsider = yield* channels
        .react(agent("thread-auto"), { channel, message, kind: "thumbs_down" })
        .pipe(Effect.flip);
      assert.include(outsider.message, "Only members");
      const missing = yield* channels
        .react(user, { channel, message: 99, kind: "check" })
        .pipe(Effect.flip);
      assert.include(missing.message, "No message in this channel has seq 99");

      yield* channels.react(user, { channel, message, kind: "check", remove: true });
      yield* channels.react(user, { channel, message, kind: "check", remove: true });
      yield* channels.react(agent("thread-full-b"), {
        channel,
        message,
        kind: "thumbs_up",
        remove: true,
      });
      assert.deepStrictEqual(yield* reactionsNow, [
        { kind: "check", by: [{ ...agent("thread-full-b"), delivered: true }] },
      ]);
    }),
  );

  it.effect("pins messages for everyone in the channel and drops a withdrawn one", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* channels.create(agent("thread-full-a"), {
        ownerEnvironmentId: environmentId,
        name: "pins",
        description: "",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      yield* channels.inviteMember(agent("thread-full-a"), {
        channel,
        member: member("thread-full-b"),
      });
      const pinsNow = Effect.gen(function* () {
        const first = yield* channels.subscribeChannel(channel).pipe(Stream.runHead);
        assert(first._tag === "Some" && first.value.type === "snapshot");
        return (first.value.pins ?? []).map((pin) => [
          pin.message.seq,
          "threadId" in pin.pinnedBy ? pin.pinnedBy.threadId : "user",
        ]);
      });

      const question = yield* channels.post(agent("thread-full-a"), {
        channel,
        text: "<@user> Ship on Friday?",
        pin: true,
      });
      const blocker = yield* channels.post(agent("thread-full-b"), { channel, text: "CI is red." });
      yield* channels.post(agent("thread-full-a"), { channel, text: "Tests pass." });
      assert.deepStrictEqual(yield* pinsNow, [[1, "thread-full-a"]]);

      // Anyone in the channel pins any message, by id or by seq; pinning twice changes nothing.
      yield* channels.pinMessage(user, { channel, message: blocker.message.id, pinned: true });
      yield* channels.pinMessage(agent("thread-full-b"), { channel, message: 3, pinned: true });
      yield* channels.pinMessage(agent("thread-full-a"), { channel, message: 3, pinned: true });
      assert.deepStrictEqual(yield* pinsNow, [
        [3, "thread-full-b"],
        [2, "user"],
        [1, "thread-full-a"],
      ]);
      const outsider = yield* channels
        .pinMessage(agent("thread-auto"), { channel, message: 1, pinned: true })
        .pipe(Effect.flip);
      assert.include(outsider.message, "Only members");

      // Unpinning is anyone's too, and a read lists what is still pinned.
      yield* channels.pinMessage(user, { channel, message: 3, pinned: false });
      const read = yield* channels.memberRead(member("thread-full-b"), { channel, before: 0 });
      assert.deepStrictEqual(
        read.pins.map((pin) => pin.message.text),
        ["CI is red.", "<@user> Ship on Friday?"],
      );

      // Withdrawing a pinned message unpins it, and a withdrawn message cannot be pinned.
      const subscribed = yield* Deferred.make<void>();
      const events = yield* channels.subscribeChannel(channel).pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.filter((event) => event.type === "pins.changed"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* channels.amend(agent("thread-full-a"), {
        channel,
        messageId: question.message.id,
        text: "",
      });
      const [changed] = yield* Fiber.join(events);
      assert(changed?.type === "pins.changed");
      assert.deepStrictEqual(
        changed.pins.map((pin) => pin.message.seq),
        [2],
      );
      const refused = yield* channels
        .pinMessage(user, { channel, message: question.message.id, pinned: true })
        .pipe(Effect.flip);
      assert.include(refused.message, "withdrawn");
      assert.deepStrictEqual(yield* pinsNow, [[2, "user"]]);
    }),
  );

  it.effect("keeps the names of members that left until they join again", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* channels.create(agent("thread-full-a"), {
        ownerEnvironmentId: environmentId,
        name: "leaving",
        description: "",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      yield* channels.inviteMember(user, { channel, member: member("thread-full-b") });
      yield* channels.inviteMember(user, { channel, member: member("thread-full-c") });
      yield* channels.post(agent("thread-full-b"), { channel, text: "Done." });
      const snapshot = channels.subscribeChannel(channel).pipe(
        Stream.runHead,
        Effect.map((first) => {
          assert(first._tag === "Some" && first.value.type === "snapshot");
          return first.value;
        }),
      );
      const formerTitles = snapshot.pipe(
        Effect.map((first) =>
          (first.formerMembers ?? []).map((former) => [former.threadId, former.title]),
        ),
      );

      yield* channels.removeMember(user, { channel, member: member("thread-full-b") });
      assert.deepStrictEqual(yield* formerTitles, [["thread-full-b", "Title of thread-full-b"]]);
      const read = yield* channels.memberRead(member("thread-full-a"), { channel });
      assert.deepStrictEqual(
        [read.members.map((m) => m.threadId), read.formerMembers.map((m) => m.threadId)],
        [["thread-full-a", "thread-full-c"], ["thread-full-b"]],
      );

      // A deleted thread is gone by the time it leaves; the title it last had stays.
      yield* channels.refreshMemberTitle(member("thread-full-c"), "Investigate the flaky test");
      delete threadModes["thread-full-c"];
      yield* channels.removeThreadMemberships(member("thread-full-c"));
      threadModes["thread-full-c"] = "full-access";
      assert.deepStrictEqual(yield* formerTitles, [
        ["thread-full-b", "Title of thread-full-b"],
        ["thread-full-c", "Investigate the flaky test"],
      ]);

      yield* channels.inviteMember(user, { channel, member: member("thread-full-b") });
      const rejoined = yield* snapshot;
      assert.deepStrictEqual(
        [
          rejoined.members.map((m) => m.threadId),
          (rejoined.formerMembers ?? []).map((m) => m.threadId),
        ],
        [["thread-full-a", "thread-full-b"], ["thread-full-c"]],
      );
    }),
  );

  it.effect("pages history by count and by bytes", () =>
    Effect.gen(function* () {
      const channels = yield* Channels.ChannelService;
      const created = yield* channels.create(user, {
        ownerEnvironmentId: environmentId,
        name: "long",
        description: "",
        permissionLevel: "full-access",
      });
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      yield* Effect.forEach(Array.from({ length: 60 }), (_, index) =>
        channels.post(user, { channel, text: `message ${index + 1}` }),
      );

      const [snapshot] = yield* channels
        .subscribeChannel(channel)
        .pipe(Stream.take(1), Stream.runCollect);
      assert(snapshot?.type === "snapshot");
      assert.deepStrictEqual(
        [snapshot.messages.length, snapshot.messages[0]?.seq, snapshot.before],
        [50, 11, 11],
      );
      const older = yield* channels.history(channel, 11);
      assert.deepStrictEqual(
        [older.messages.length, older.messages[0]?.text, older.before],
        [10, "message 1", null],
      );

      const large = "x".repeat(30 * 1024);
      yield* Effect.forEach([1, 2, 3], () => channels.post(user, { channel, text: large }));
      const bounded = yield* channels.history(channel, 64);
      assert.deepStrictEqual(
        bounded.messages.map((message) => message.seq),
        [62, 63],
      );
      assert.strictEqual(bounded.before, 62);
    }),
  );
});
