// oxlint-disable effecttsgo/node-builtin-import -- seeds an upload synchronously
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  isUnknownUnionMember,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChannelError, ChannelRef, ChannelSyncEnvelope } from "@t3tools/contracts/channel";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2LinkOrigin,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Reactor from "./ChannelDeliveryReactor.ts";
import * as ChannelSync from "./ChannelSync.ts";
import * as Channels from "./ChannelService.ts";

interface ThreadState {
  runtimeMode: RuntimeMode;
  working: boolean;
  settled?: boolean;
  linkOrigin?: OrchestrationV2LinkOrigin;
}

const user = { kind: "user" as const };

/** One environment: its own channel database, threads and delivery reactor. */
const makeEnvironment = (name: string) =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make(name);
    const threads = new Map<string, ThreadState>();
    const sends: Array<ThreadManagement.ThreadManagementSendInput> = [];
    const management = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.sync(() => {
          const state = threads.get(threadId);
          return state === undefined
            ? null
            : ({
                id: threadId,
                title: `Title of ${threadId}`,
                projectId: ProjectId.make("project"),
                runtimeMode: state.runtimeMode,
                ...(state.linkOrigin === undefined ? {} : { linkOrigin: state.linkOrigin }),
                archivedAt: null,
                deletedAt: null,
                settledOverride: state.settled === true ? "settled" : null,
                pendingRuntimeRequest: null,
                activityRunStatus: state.working ? "running" : null,
                status: state.working ? "running" : "idle",
                pendingBackgroundTasks: [],
              } as unknown as OrchestrationV2ThreadShell);
        }),
      sendToThread: (input: ThreadManagement.ThreadManagementSendInput) =>
        Effect.sync(() => {
          sends.push(input);
          return {
            dispatch: { sequence: sends.length, storedEvents: [] },
            message: {
              id: input.messageId,
              text: input.text,
              channelDelivery: input.channelDelivery,
            },
            delivery: "started",
          } as unknown as ThreadManagement.ThreadManagementSendResult;
        }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const context = yield* Layer.build(
      Layer.effect(Reactor.ChannelDeliveryReactor, Reactor.make).pipe(
        Layer.provideMerge(Channels.layerMemory),
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layerSecureRandom,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            Layer.succeed(ThreadManagement.ThreadManagementService, management),
            Layer.succeed(Orchestrator.OrchestratorV2, {
              streamDomainEvents: Stream.empty,
            } as unknown as Orchestrator.OrchestratorV2["Service"]),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: `t3-${name}-` }),
            DocumentText.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    );
    const channels = Context.get(context, Channels.ChannelService);
    const reactor = Context.get(context, Reactor.ChannelDeliveryReactor);
    const agent = (threadId: string) => ({
      kind: "agent" as const,
      environmentId,
      threadId: ThreadId.make(threadId),
    });
    const thread = (threadId: string, state: ThreadState) => {
      threads.set(threadId, state);
      return agent(threadId);
    };
    /** Runs this side's delivery check for its own threads. */
    const deliver = Effect.suspend(() =>
      Effect.forEach([...threads.keys()], (threadId) =>
        reactor.recheck({ environmentId, threadId: ThreadId.make(threadId) }),
      ),
    ).pipe(Effect.andThen(reactor.drain));
    const sentTo = (threadId: string) => sends.filter((send) => send.threadId === threadId);
    const texts = (channel: ChannelRef) =>
      channels
        .history(channel, Number.MAX_SAFE_INTEGER)
        .pipe(
          Effect.map((page) =>
            page.messages.map(
              (message) => `${message.seq}:${message.amendment?.text ?? message.text}`,
            ),
          ),
        );
    const { attachmentsDir } = Context.get(context, ServerConfig.ServerConfig);
    /** An image uploaded to this environment, not yet sent anywhere. */
    const upload = (fileName: string, bytes: Uint8Array = new Uint8Array([1, 2])) => {
      const id = createPendingAttachmentId();
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${id}.png`), bytes);
      return {
        type: "image" as const,
        id: ChatAttachmentId.make(id),
        name: fileName,
        mimeType: "image/png",
        sizeBytes: bytes.byteLength,
      };
    };
    /** The bytes this environment holds for an attachment id, if any. */
    const stored = (attachmentId: string) => {
      const path = NodePath.join(attachmentsDir, `${attachmentId}.png`);
      return NodeFS.existsSync(path) ? new Uint8Array(NodeFS.readFileSync(path)) : undefined;
    };
    /** Each message's file names, and where its files are held when not here. */
    const files = (channel: ChannelRef) =>
      channels
        .history(channel, Number.MAX_SAFE_INTEGER)
        .pipe(
          Effect.map((page) =>
            page.messages.map((message) => [
              message.attachments?.map((attachment) => attachment.name),
              message.attachmentsElsewhere,
            ]),
          ),
        );
    return {
      environmentId,
      context,
      upload,
      stored,
      files,
      channels,
      threads,
      sends,
      agent,
      thread,
      deliver,
      sentTo,
      texts,
    };
  });

type Environment = Effect.Success<ReturnType<typeof makeEnvironment>>;

/** What a build before file sync (v0.1.17-channels.2) sends and reads: no `files`. */
const withoutFiles = ({ files: _files, ...envelope }: ChannelSyncEnvelope): ChannelSyncEnvelope =>
  envelope;

/**
 * What a build before pins (v0.1.17-channels.3) sends and reads: no pins in the owner's state, and
 * no `pin` ops, which its decoder drops while their seqs are still acknowledged.
 */
const withoutPins = (envelope: ChannelSyncEnvelope): ChannelSyncEnvelope => ({
  ...envelope,
  owned: envelope.owned.map(({ state, ...owned }) => {
    if (state === undefined) return owned;
    const { pins: _pins, ...rest } = state;
    return { ...owned, state: rest };
  }),
  mirrored: envelope.mirrored.map((mirrored) => ({
    ...mirrored,
    ops: mirrored.ops.filter((op) => isUnknownUnionMember(op) || op.kind !== "pin"),
  })),
});

/**
 * A link `holder` holds on `server`, as the follower drives it: the holder prepares, the server
 * answers through the `t3_channel_sync` handler's exchange, the holder applies the answer.
 * `older` runs one side as the previous build, which neither sends nor reads files.
 */
const linkBetween = (
  holder: Environment,
  server: Environment,
  access: AuthMcpClientAccess,
  older?: "holder" | "server",
  /** Changes every envelope both ways, as a peer on an older build would see and send it. */
  across: (envelope: ChannelSyncEnvelope) => ChannelSyncEnvelope = (envelope) => envelope,
) => {
  const towardServer: Channels.ChannelPeer = {
    environmentId: server.environmentId,
    direction: "outgoing",
    access,
  };
  const towardHolder: Channels.ChannelPeer = {
    environmentId: holder.environmentId,
    direction: "incoming",
    sessionId: `session-of-${holder.environmentId}`,
    access,
  };
  let carry = Channels.initialSyncCarry;
  /** Every envelope that went either way, as it travelled. */
  const sent: Array<ChannelSyncEnvelope> = [];
  const answer = (envelope: ChannelSyncEnvelope) =>
    ChannelSync.exchange(
      towardHolder,
      across(older === "server" ? withoutFiles(envelope) : envelope),
    ).pipe(
      Effect.map((answered) => across(older === "holder" ? withoutFiles(answered) : answered)),
      Effect.provide(server.context),
      Effect.provideService(ChannelSync.SyncWait, Duration.zero),
    );
  const prepare = Effect.suspend(() =>
    holder.channels.sync.prepare(
      towardServer,
      older === "holder" ? { refused: carry.refused, wants: undefined } : carry,
    ),
  ).pipe(
    Effect.map((prepared) => ({
      ...prepared,
      envelope: older === "holder" ? withoutFiles(prepared.envelope) : prepared.envelope,
    })),
  );
  const receive = (envelope: ChannelSyncEnvelope) =>
    holder.channels.sync
      .receive(towardServer, older === "server" ? withoutFiles(envelope) : envelope)
      .pipe(Effect.tap((received) => Effect.sync(() => (carry = received.carry))));
  /** One exchange; `tamper` changes the answer on its way back. */
  const exchangeOnce = (tamper: (envelope: ChannelSyncEnvelope) => ChannelSyncEnvelope) =>
    Effect.gen(function* () {
      const request = yield* prepare;
      sent.push(request.envelope);
      const answered = tamper(yield* answer(request.envelope));
      sent.push(answered);
      const received = yield* receive(answered);
      return request.content || received.content;
    });
  const round = exchangeOnce((envelope) => envelope);
  /** Exchanges until neither side has anything left; a loop would fail the bound. */
  const settle = Effect.gen(function* () {
    for (let rounds = 0; rounds < 20; rounds++) {
      if (!(yield* round)) return rounds;
    }
    return assert.fail("The environments never settled.");
  });
  return {
    towardServer,
    towardHolder,
    answer,
    prepare,
    receive,
    round,
    exchangeOnce,
    settle,
    sent,
  };
};

const topologies = [
  { name: "the owner holds the link", ownerHolds: true },
  { name: "the member's environment holds the link", ownerHolds: false },
] as const;

{
  const setUp = (
    topology: (typeof topologies)[number],
    access: AuthMcpClientAccess = "full-access",
    across?: (envelope: ChannelSyncEnvelope) => ChannelSyncEnvelope,
  ) =>
    Effect.gen(function* () {
      const owner = yield* makeEnvironment("environment-owner");
      const mirror = yield* makeEnvironment("environment-member");
      const link = topology.ownerHolds
        ? linkBetween(owner, mirror, access, undefined, across)
        : linkBetween(mirror, owner, access, undefined, across);
      // The first exchange is how each side learns the other can share channels.
      yield* link.settle;
      return { owner, mirror, link };
    });

  it.effect.each(topologies)("a remote member takes part fully when $name", (topology) =>
    Effect.gen(function* () {
      const { owner, mirror, link } = yield* setUp(topology);
      const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
      mirror.thread("worker", { runtimeMode: "full-access", working: false });
      mirror.thread("busy", { runtimeMode: "full-access", working: true });
      const created = yield* owner.channels.create(lead, {
        ownerEnvironmentId: owner.environmentId,
        name: "release",
        description: "Ship 1.2",
      });
      const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
      yield* owner.channels.post(user, { channel, text: "Before anyone joined." });
      for (const threadId of ["worker", "busy"]) {
        yield* owner.channels.inviteMember(lead, {
          channel,
          member: { environmentId: mirror.environmentId, threadId: ThreadId.make(threadId) },
        });
      }
      yield* link.settle;

      // The invite notice comes from the thread's own environment, with the history it holds.
      yield* mirror.deliver;
      const notice = mirror.sentTo("worker")[0]?.text ?? "";
      assert.include(notice, '"Title of lead" <@lead> invited you to this channel.');
      assert.include(notice, "Earlier messages:\n[1] the user: Before anyone joined.");
      assert.strictEqual(mirror.sentTo("busy").length, 1);
      const [shell] = (yield* mirror.channels.memberChannels(mirror.agent("worker"))).map(
        (entry) => entry.shell,
      );
      assert.deepStrictEqual(
        [shell?.ownerEnvironmentId, shell?.channelId, shell?.memberCount],
        [owner.environmentId, created.channelId, 3],
      );

      // A post on each side; the mirror's is pending until the owner gives it its seq.
      yield* owner.channels.post(user, { channel, text: "Who takes the changelog?" });
      const fromMirror = yield* mirror.channels.post(mirror.agent("worker"), {
        channel: { ownerEnvironmentId: mirror.environmentId, channelId: created.channelId },
        text: "I will.",
      });
      assert.deepStrictEqual([fromMirror.pending, fromMirror.message.seq], [true, 0]);
      yield* link.settle;
      const expected = ["1:Before anyone joined.", "2:Who takes the changelog?", "3:I will."];
      assert.deepStrictEqual(yield* owner.texts(channel), expected);
      assert.deepStrictEqual(yield* mirror.texts(channel), expected);

      // Delivery on the member's side: the idle one gets the batch, the working one a mention.
      mirror.sends.length = 0;
      yield* owner.channels.post(lead, { channel, text: "<@busy> please check CI." });
      yield* link.settle;
      yield* mirror.deliver;
      const toWorker = mirror.sentTo("worker")[0]?.text ?? "";
      assert.include(toWorker, "the user: Who takes the changelog?");
      assert.include(toWorker, '"Title of lead" <@lead>: <@busy> please check CI.');
      assert.include(mirror.sentTo("busy")[0]?.text ?? "", "<@you> please check CI.");

      // Read markers travel back to the owner, where the user sees them.
      yield* owner.deliver;
      yield* link.settle;
      const page = yield* owner.channels.memberRead(lead, { channel, before: 0 });
      const markers = Object.fromEntries(
        page.members.map((member) => [member.threadId, [member.title, member.lastReadSeq]]),
      );
      assert.deepStrictEqual(markers, {
        lead: ["Title of lead", 4],
        worker: ["Title of worker", 4],
        busy: ["Title of busy", 4],
      });

      // A member that leaves keeps its name on the mirror too.
      yield* owner.channels.removeMember(user, {
        channel,
        member: { environmentId: mirror.environmentId, threadId: ThreadId.make("worker") },
      });
      yield* link.settle;
      const onMirror = yield* mirror.channels.subscribeChannel(channel).pipe(Stream.runHead);
      assert(onMirror._tag === "Some" && onMirror.value.type === "snapshot");
      assert.deepStrictEqual(
        [
          onMirror.value.members.map((member) => member.threadId).toSorted(),
          (onMirror.value.formerMembers ?? []).map((former) => [former.threadId, former.title]),
        ],
        [["busy", "lead"], [["worker", "Title of worker"]]],
      );
    }),
  );

  it.effect.each(topologies)("a dropped link converges without duplicates when $name", (topology) =>
    Effect.gen(function* () {
      const { owner, mirror, link } = yield* setUp(topology);
      const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
      const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
      const created = yield* owner.channels.create(lead, {
        ownerEnvironmentId: owner.environmentId,
        name: "offline",
        description: "",
      });
      const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
      yield* owner.channels.inviteMember(lead, {
        channel,
        member: { environmentId: mirror.environmentId, threadId: worker.threadId },
      });
      yield* link.settle;

      // While the link is down both sides keep working; the mirror queues its posts.
      yield* owner.channels.post(lead, { channel, text: "owner 1" });
      yield* mirror.channels.post(worker, { channel, text: "mirror 1" });
      yield* owner.channels.post(user, { channel, text: "owner 2" });
      yield* mirror.channels.post(worker, { channel, text: "mirror 2" });
      assert.deepStrictEqual(yield* mirror.texts(channel), []);

      // An exchange whose answer is lost on the way back, then the same step replayed.
      const sent = yield* link.prepare;
      yield* link.answer(sent.envelope);
      const answer = yield* link.answer(sent.envelope);
      yield* link.receive(answer);
      yield* link.receive(answer);
      yield* link.settle;

      const both = [yield* owner.texts(channel), yield* mirror.texts(channel)];
      assert.deepStrictEqual(both[0], both[1]);
      assert.deepStrictEqual(both[0]?.map((text) => text.slice(text.indexOf(":") + 1)).toSorted(), [
        "mirror 1",
        "mirror 2",
        "owner 1",
        "owner 2",
      ]);
      assert.deepStrictEqual(
        both[0]?.map((text) => Number(text.slice(0, text.indexOf(":")))),
        [1, 2, 3, 4],
      );
      // Nothing is left to send either way.
      assert.isFalse(yield* link.round);
    }),
  );

  it.effect.each(topologies)(
    "membership follows the thread's mode and the link's access when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology, "auto");
        // Below full access a link is fenced: on the side it reaches, only threads it started take part.
        const holder = topology.ownerHolds ? owner : mirror;
        const startedByLink = {
          linkOrigin: {
            sessionId: `session-of-${holder.environmentId}`,
            label: "Linked",
            access: "auto" as const,
          },
        };
        const onOwner = topology.ownerHolds ? {} : startedByLink;
        const onMirror = topology.ownerHolds ? startedByLink : {};
        const lead = owner.thread("lead", { runtimeMode: "auto", working: false, ...onOwner });
        mirror.thread("auto-worker", { runtimeMode: "auto", working: false, ...onMirror });
        mirror.thread("full-worker", { runtimeMode: "full-access", working: false, ...onMirror });
        const created = yield* owner.channels.create(lead, {
          ownerEnvironmentId: owner.environmentId,
          name: "modes",
          description: "",
        });
        const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
        const remote = (threadId: string) => ({
          environmentId: mirror.environmentId,
          threadId: ThreadId.make(threadId),
        });

        // Only the member's environment knows its mode: the owner accepts, the mirror refuses.
        yield* owner.channels.inviteMember(lead, { channel, member: remote("auto-worker") });
        yield* owner.channels.inviteMember(lead, { channel, member: remote("full-worker") });
        yield* link.settle;
        const members = (yield* owner.channels.memberRead(lead, { channel, before: 0 })).members;
        assert.deepStrictEqual(
          members.map((member) => member.threadId),
          ["auto-worker", "lead"],
        );
        yield* mirror.deliver;
        assert.strictEqual(mirror.sentTo("full-worker").length, 0);

        // A local invite on the mirror is checked there at once.
        const refused = yield* mirror.channels
          .inviteMember(mirror.agent("auto-worker"), { channel, member: remote("full-worker") })
          .pipe(Effect.flip);
        assert.include(refused.message, "exactly the channel's mode");

        // A full-access channel cannot be shared over a link approved for auto.
        const full = owner.thread("full-lead", { runtimeMode: "full-access", working: false });
        const fullChannel = yield* owner.channels.create(full, {
          ownerEnvironmentId: owner.environmentId,
          name: "full",
          description: "",
        });
        const aboveLink = yield* owner.channels
          .inviteMember(full, {
            channel: { ownerEnvironmentId: owner.environmentId, channelId: fullChannel.channelId },
            member: remote("full-worker"),
          })
          .pipe(Effect.flip);
        assert.include(aboveLink.message, "above the auto access");
      }),
  );

  it.effect.each(topologies)(
    "a reaction reaches the owner and is delivered where its author runs when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology);
        const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
        const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
        const created = yield* owner.channels.create(lead, {
          ownerEnvironmentId: owner.environmentId,
          name: "reactions",
          description: "",
        });
        const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
        yield* owner.channels.inviteMember(lead, {
          channel,
          member: { environmentId: mirror.environmentId, threadId: worker.threadId },
        });
        const asked = yield* owner.channels.post(lead, { channel, text: "Can you check CI?" });
        yield* link.settle;
        const reported = yield* mirror.channels.post(worker, { channel, text: "CI is green." });
        yield* link.settle;
        yield* owner.deliver;
        yield* mirror.deliver;
        owner.sends.length = 0;
        mirror.sends.length = 0;

        // Each side reacts to the other's message; the mirror's waits for the owner like a post.
        yield* mirror.channels.react(worker, { channel, message: asked.message.id, kind: "check" });
        yield* mirror.channels.react(worker, {
          channel,
          message: asked.message.id,
          kind: "thumbs_up",
        });
        yield* mirror.channels.react(worker, {
          channel,
          message: asked.message.id,
          kind: "thumbs_up",
          remove: true,
        });
        yield* owner.channels.react(user, {
          channel,
          message: reported.message.id,
          kind: "thumbs_up",
        });
        yield* link.settle;
        const reactions = (environment: Environment) =>
          environment.channels
            .history(channel, Number.MAX_SAFE_INTEGER)
            .pipe(Effect.map((page) => page.messages.map((message) => message.reactions ?? [])));
        // Whether a reaction reached its author is known only where the author runs.
        const shown = (lead: object, worker: object) => [
          [{ kind: "check" as const, by: [{ ...mirror.agent("worker"), ...lead }] }],
          [{ kind: "thumbs_up" as const, by: [{ ...user, ...worker }] }],
        ];
        assert.deepStrictEqual(yield* reactions(owner), shown({ delivered: false }, {}));
        assert.deepStrictEqual(yield* reactions(mirror), shown({}, { delivered: false }));

        yield* owner.deliver;
        yield* mirror.deliver;
        assert.deepStrictEqual(yield* reactions(owner), shown({ delivered: true }, {}));
        assert.deepStrictEqual(yield* reactions(mirror), shown({}, { delivered: true }));
        assert.include(
          owner.sentTo("lead")[0]?.text ?? "",
          `"Title of worker" <@worker> reacted check to your message (${asked.message.id})`,
        );
        assert.include(
          mirror.sentTo("worker")[0]?.text ?? "",
          `the user reacted thumbs_up to your message (${reported.message.id})`,
        );
        // Another exchange re-sends nothing that delivers twice.
        yield* link.settle;
        yield* owner.deliver;
        yield* mirror.deliver;
        assert.deepStrictEqual([owner.sends.length, mirror.sends.length], [1, 1]);
      }),
  );

  /** The pins `environment` shows: each pinned message's seq and who pinned it, newest first. */
  const pinsOn = (environment: Environment, channel: ChannelRef) =>
    environment.channels.subscribeChannel(channel).pipe(
      Stream.runHead,
      Effect.map((first) =>
        first._tag === "Some" && first.value.type === "snapshot"
          ? (first.value.pins ?? []).map((pin) => [
              pin.message.seq,
              "threadId" in pin.pinnedBy ? pin.pinnedBy.threadId : "user",
            ])
          : [],
      ),
    );

  /** A channel on the owner with `lead` there and `worker` on the mirror, invited and settled. */
  const pinsChannel = (owner: Environment, mirror: Environment) =>
    Effect.gen(function* () {
      const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
      const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
      const created = yield* owner.channels.create(lead, {
        ownerEnvironmentId: owner.environmentId,
        name: "pins",
        description: "",
      });
      const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
      yield* owner.channels.inviteMember(lead, {
        channel,
        member: { environmentId: mirror.environmentId, threadId: worker.threadId },
      });
      return { lead, worker, channel };
    });

  it.effect.each(topologies)(
    "pins and unpins from either side reach the other when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology);
        const { lead, worker, channel } = yield* pinsChannel(owner, mirror);
        yield* link.settle;

        // Pinned as it is posted on the mirror: the owner pins it when it accepts the post.
        const decision = yield* mirror.channels.post(worker, {
          channel,
          text: "<@user> Which schema version?",
          pin: true,
        });
        yield* link.settle;
        yield* owner.channels.post(lead, { channel, text: "Blocked on CI." });
        yield* link.settle;
        yield* owner.channels.pinMessage(user, { channel, message: 2, pinned: true });
        yield* link.settle;
        const both = [
          [2, "user"],
          [1, "worker"],
        ];
        assert.deepStrictEqual(yield* pinsOn(owner, channel), both);
        assert.deepStrictEqual(yield* pinsOn(mirror, channel), both);

        // The mirror's unpin shows there at once and on the owner after the exchange.
        yield* mirror.channels.pinMessage(worker, { channel, message: 2, pinned: false });
        assert.deepStrictEqual(yield* pinsOn(mirror, channel), [[1, "worker"]]);
        yield* link.settle;
        assert.deepStrictEqual(yield* pinsOn(owner, channel), [[1, "worker"]]);

        // Withdrawing the pinned question unpins it everywhere.
        yield* mirror.channels.amend(worker, { channel, messageId: decision.message.id, text: "" });
        yield* link.settle;
        assert.deepStrictEqual(yield* pinsOn(owner, channel), []);
        assert.deepStrictEqual(yield* pinsOn(mirror, channel), []);
      }),
  );

  it.effect.each(topologies)(
    "a peer on a build without pins still syncs, and pins stay where they are kept when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology, "full-access", withoutPins);
        const { lead, worker, channel } = yield* pinsChannel(owner, mirror);
        yield* link.settle;

        // An older owner keeps no pins: the mirror's pin shows until the owner acknowledges it.
        yield* mirror.channels.post(worker, { channel, text: "Need a decision.", pin: true });
        yield* link.settle;
        yield* owner.channels.post(lead, { channel, text: "On it." });
        yield* link.settle;
        yield* mirror.channels.pinMessage(worker, { channel, message: 2, pinned: true });
        assert.deepStrictEqual(yield* pinsOn(mirror, channel), [[2, "worker"]]);
        yield* link.settle;
        // The older owner skipped the op, so its acknowledgement rides the follower's next round.
        yield* link.round;
        assert.deepStrictEqual(yield* pinsOn(mirror, channel), []);
        assert.deepStrictEqual(yield* pinsOn(owner, channel), []);

        // An older mirror never hears of the owner's pins; messages still flow both ways.
        yield* owner.channels.pinMessage(user, { channel, message: 1, pinned: true });
        yield* mirror.channels.post(worker, { channel, text: "Thanks." });
        yield* link.settle;
        assert.deepStrictEqual(yield* pinsOn(owner, channel), [[1, "user"]]);
        assert.deepStrictEqual(yield* pinsOn(mirror, channel), []);
        const texts = ["1:Need a decision.", "2:On it.", "3:Thanks."];
        assert.deepStrictEqual(yield* owner.texts(channel), texts);
        assert.deepStrictEqual(yield* mirror.texts(channel), texts);
      }),
  );

  /** Seq, the root's seq for a reply, and text of each message `environment` holds. */
  const threadsOn = (environment: Environment, channel: ChannelRef) =>
    environment.channels
      .history(channel, Number.MAX_SAFE_INTEGER)
      .pipe(
        Effect.map((page) =>
          page.messages.map((message) => [message.seq, message.replyTo?.seq ?? null, message.text]),
        ),
      );

  /** `lead` and `bystander` on the owner, `worker` and `watcher` on the mirror, all idle. */
  const repliesChannel = (
    owner: Environment,
    mirror: Environment,
    link: { settle: Effect.Effect<number, ChannelError> },
  ) =>
    Effect.gen(function* () {
      const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
      const bystander = owner.thread("bystander", { runtimeMode: "full-access", working: false });
      const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
      const idle = mirror.thread("idle", { runtimeMode: "full-access", working: false });
      const created = yield* owner.channels.create(lead, {
        ownerEnvironmentId: owner.environmentId,
        name: "replies",
        description: "",
      });
      const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
      for (const member of [bystander, worker, idle]) {
        yield* owner.channels.inviteMember(lead, {
          channel,
          member: { environmentId: member.environmentId, threadId: member.threadId },
        });
      }
      yield* link.settle;
      yield* owner.deliver;
      yield* mirror.deliver;
      return { lead, worker, channel };
    });

  it.effect.each(topologies)(
    "replies from either side keep their thread and reach only its watchers when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology);
        const { lead, worker, channel } = yield* repliesChannel(owner, mirror, link);
        const root = yield* owner.channels.post(lead, {
          channel,
          text: "Per-year invoice numbers? <@worker>",
        });
        yield* link.settle;
        yield* owner.deliver;
        yield* mirror.deliver;
        const sentBefore = (environment: Environment, threadId: string) =>
          environment.sentTo(threadId).length;
        const counts = () => [
          sentBefore(owner, "lead"),
          sentBefore(owner, "bystander"),
          sentBefore(mirror, "worker"),
          sentBefore(mirror, "idle"),
        ];
        const before = counts();

        // Posted on the mirror by seq: it joins the thread on the owner too.
        yield* mirror.channels.post(worker, { channel, text: "Yes, per-year.", replyTo: 1 });
        yield* link.settle;
        // The owner's reply to the mirror's reply attaches to the same root.
        yield* owner.channels.post(lead, { channel, text: "Done.", replyTo: 2 });
        yield* link.settle;
        yield* owner.deliver;
        yield* mirror.deliver;
        const expected = [
          [1, null, root.message.text],
          [2, 1, "Yes, per-year."],
          [3, 1, "Done."],
        ];
        assert.deepStrictEqual(yield* threadsOn(owner, channel), expected);
        assert.deepStrictEqual(yield* threadsOn(mirror, channel), expected);
        // Each environment delivers to its own watchers only.
        assert.deepStrictEqual(
          counts().map((count, index) => count - (before[index] ?? 0)),
          [1, 0, 1, 0],
        );
        assert.include(owner.sentTo("lead").at(-1)?.text ?? "", "↳ reply to [1]");
        assert.include(mirror.sentTo("worker").at(-1)?.text ?? "", "[3] ");
      }),
  );

  /**
   * What a build before replies (v0.1.17-channels.3) sends and reads: no `replyTo` on messages
   * nor on post ops.
   */
  const withoutReplies = (envelope: ChannelSyncEnvelope): ChannelSyncEnvelope => ({
    ...envelope,
    owned: envelope.owned.map((owned) => ({
      ...owned,
      messages: owned.messages.map(({ replyTo: _replyTo, ...message }) => message),
    })),
    mirrored: envelope.mirrored.map((mirrored) => ({
      ...mirrored,
      ops: mirrored.ops.map((op) => {
        if (isUnknownUnionMember(op) || op.kind !== "post") return op;
        const { replyTo: _replyTo, ...plain } = op;
        return plain;
      }),
    })),
  });

  it.effect.each(topologies)(
    "a peer on a build without replies keeps them as plain messages when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology, "full-access", withoutReplies);
        const { lead, worker, channel } = yield* repliesChannel(owner, mirror, link);
        yield* owner.channels.post(lead, { channel, text: "Per-year?" });
        yield* link.settle;
        yield* mirror.channels.post(worker, { channel, text: "Yes.", replyTo: 1 });
        yield* owner.channels.post(lead, { channel, text: "Agreed.", replyTo: 1 });
        yield* link.settle;
        const plain = [
          [1, null, "Per-year?"],
          [2, null, "Agreed."],
          [3, null, "Yes."],
        ];
        // An older owner posts the mirror's reply plain; an older mirror shows the owner's plain.
        assert.deepStrictEqual(yield* threadsOn(mirror, channel), plain);
        assert.deepStrictEqual(
          (yield* threadsOn(owner, channel)).map(([seq, , text]) => [seq, text]),
          plain.map(([seq, , text]) => [seq, text]),
        );
      }),
  );

  /** What a build before outside apps posted in channels sends and reads: no `via` anywhere. */
  const withoutVia = (envelope: ChannelSyncEnvelope): ChannelSyncEnvelope => ({
    ...envelope,
    owned: envelope.owned.map((owned) => ({
      ...owned,
      messages: owned.messages.map(({ via: _via, ...message }) => message),
    })),
    mirrored: envelope.mirrored.map((mirrored) => ({
      ...mirrored,
      ops: mirrored.ops.map((op) => {
        if (isUnknownUnionMember(op) || op.kind !== "post") return op;
        const { via: _via, ...plain } = op;
        return plain;
      }),
    })),
  });

  it.effect.each(topologies)(
    "an outside app's mark travels with its posts both ways, and an older peer drops only the mark when $name",
    (topology) =>
      Effect.gen(function* () {
        // Stripped, the mirror's mark is lost on the owner and the owner's is never sent; the
        // owner still holds the mark of what was posted there.
        for (const [across, onOwner, onMirror] of [
          [undefined, ["Claude Code", "Codex"], ["Claude Code", "Codex"]],
          [withoutVia, ["Claude Code", undefined], [undefined, undefined]],
        ] as const) {
          const { owner, mirror, link } = yield* setUp(topology, "full-access", across);
          const { channel } = yield* repliesChannel(owner, mirror, link);
          yield* owner.channels.post(user, {
            channel,
            text: "From the terminal.",
            via: "Claude Code",
          });
          yield* mirror.channels.post(user, { channel, text: "From another one.", via: "Codex" });
          yield* link.settle;
          for (const [environment, marked] of [
            [owner, onOwner],
            [mirror, onMirror],
          ] as const) {
            const page = yield* environment.channels.history(channel, Number.MAX_SAFE_INTEGER);
            assert.deepStrictEqual(
              page.messages.map((message) => [message.text, message.via]),
              [
                ["From the terminal.", marked[0]],
                ["From another one.", marked[1]],
              ],
            );
          }
        }
      }),
  );

  /** A channel on the owner with `lead` there and `worker` on the mirror, both delivered to. */
  const filesChannel = (
    owner: Environment,
    mirror: Environment,
    link: { settle: Effect.Effect<number, ChannelError> },
  ) =>
    Effect.gen(function* () {
      const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
      const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
      const created = yield* owner.channels.create(lead, {
        ownerEnvironmentId: owner.environmentId,
        name: "files",
        description: "",
      });
      const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
      yield* owner.channels.inviteMember(lead, {
        channel,
        member: { environmentId: mirror.environmentId, threadId: worker.threadId },
      });
      yield* link.settle;
      yield* mirror.deliver;
      yield* owner.deliver;
      mirror.sends.length = 0;
      owner.sends.length = 0;
      return { lead, worker, channel };
    });

  it.effect.each(topologies)(
    "files posted on either side reach the other, are delivered there and sent once when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology);
        const { worker, channel } = yield* filesChannel(owner, mirror, link);
        const plan = owner.upload("plan.png", new Uint8Array([3, 1, 4, 1, 5]));
        const result = mirror.upload("result.png", new Uint8Array([2, 7, 1, 8]));
        const plans = yield* owner.channels.post(user, {
          channel,
          text: "The plan",
          attachments: [plan],
        });
        const results = yield* mirror.channels.post(worker, {
          channel: { ownerEnvironmentId: mirror.environmentId, channelId: channel.channelId },
          text: "The result",
          attachments: [result],
        });
        yield* link.settle;

        const held = [
          [["plan.png"], undefined],
          [["result.png"], undefined],
        ];
        assert.deepStrictEqual(yield* owner.files(channel), held);
        assert.deepStrictEqual(yield* mirror.files(channel), held);
        const [planId, resultId] = [
          plans.message.attachments?.[0]?.id ?? "",
          results.message.attachments?.[0]?.id ?? "",
        ];
        assert.deepStrictEqual(mirror.stored(planId), new Uint8Array([3, 1, 4, 1, 5]));
        assert.deepStrictEqual(owner.stored(resultId), new Uint8Array([2, 7, 1, 8]));

        // Each thread receives the other side's file as if it had been posted where it runs.
        yield* mirror.deliver;
        yield* owner.deliver;
        const [toWorker] = mirror.sentTo("worker");
        assert.deepStrictEqual(
          toWorker?.attachments.map((attachment) => attachment.name),
          ["plan.png"],
        );
        assert.include(
          toWorker?.text ?? "",
          'the user: The plan\n  Attached (with this message): "plan.png".',
        );
        assert.deepStrictEqual(
          owner.sentTo("lead")[0]?.attachments.map((attachment) => attachment.name),
          ["plan.png", "result.png"],
        );

        // Bytes went once each way, and later exchanges (read markers here) carry none.
        yield* link.settle;
        const carried = link.sent.flatMap((envelope) => envelope.files?.chunks ?? []);
        assert.deepStrictEqual(
          carried.map((chunk) => chunk.attachmentId).toSorted(),
          [planId, resultId].toSorted(),
        );
        assert.isFalse(yield* link.round);
      }),
  );

  it.effect.each(topologies)(
    "a file larger than one exchange follows its message in pieces and survives a lost exchange when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology);
        const { channel } = yield* filesChannel(owner, mirror, link);
        // 5 MiB: three exchanges' worth.
        const bytes = new Uint8Array(5 * 1024 * 1024).map((_, index) => (index * 31) % 251);
        const posted = yield* owner.channels.post(user, {
          channel,
          text: "The recording",
          attachments: [owner.upload("recording.png", bytes)],
        });
        const attachmentId = posted.message.attachments?.[0]?.id ?? "";

        // The message comes first, marked as held by the owner; the bytes follow.
        while ((yield* mirror.texts(channel)).length === 0) yield* link.round;
        assert.deepStrictEqual(yield* mirror.files(channel), [
          [["recording.png"], owner.environmentId],
        ]);
        yield* owner.channels.post(user, { channel, text: "Meanwhile, text goes ahead." });

        // One exchange carrying bytes is lost on the way back and replayed; then a last piece
        // arrives with a wrong hash, is discarded and asked for again.
        yield* link.round;
        const request = yield* link.prepare;
        const lost = yield* link.answer(request.envelope);
        if (topology.ownerHolds) {
          // The mirror asked in its answer; this request carries the bytes and is lost before.
          assert.isAbove(request.envelope.files?.chunks.length ?? 0, 0);
        } else {
          assert.isAbove(lost.files?.chunks.length ?? 0, 0);
          yield* link.receive(lost);
          yield* link.receive(lost);
        }
        assert.include(yield* mirror.texts(channel), "2:Meanwhile, text goes ahead.");
        assert.strictEqual(mirror.stored(attachmentId), undefined);
        let corrupted = false;
        const corrupt = (envelope: ChannelSyncEnvelope): ChannelSyncEnvelope =>
          envelope.files === undefined || corrupted
            ? envelope
            : {
                ...envelope,
                files: {
                  ...envelope.files,
                  chunks: envelope.files.chunks.map((chunk) => {
                    if (chunk.sha256 === undefined) return chunk;
                    corrupted = true;
                    return { ...chunk, sha256: "0".repeat(64) };
                  }),
                },
              };
        for (let rounds = 0; rounds < 20 && mirror.stored(attachmentId) === undefined; rounds++) {
          // The last piece travels in the holder's request or in the answer, by topology.
          yield* link.exchangeOnce(topology.ownerHolds ? (envelope) => envelope : corrupt);
        }
        if (!topology.ownerHolds) assert.isTrue(corrupted);
        yield* link.settle;
        // Pieces of at most 2 MiB each (base64 on the wire).
        const pieces = link.sent
          .flatMap((envelope) => envelope.files?.chunks ?? [])
          .filter((chunk) => chunk.attachmentId === attachmentId);
        assert.isAtLeast(pieces.length, 3);
        assert.isTrue(pieces.every((chunk) => chunk.data.length <= (2 * 1024 * 1024 * 4) / 3 + 4));
        assert.deepStrictEqual(mirror.stored(attachmentId), bytes);
        assert.deepStrictEqual(yield* mirror.files(channel), [
          [["recording.png"], undefined],
          [undefined, undefined],
        ]);
      }),
  );

  it.effect.each(topologies)(
    "deleting the channel removes the copies it received when $name",
    (topology) =>
      Effect.gen(function* () {
        const { owner, mirror, link } = yield* setUp(topology);
        const { channel } = yield* filesChannel(owner, mirror, link);
        const posted = yield* owner.channels.post(user, {
          channel,
          text: "The plan",
          attachments: [owner.upload("plan.png")],
        });
        const attachmentId = posted.message.attachments?.[0]?.id ?? "";
        yield* link.settle;
        assert.isDefined(mirror.stored(attachmentId));

        yield* owner.channels.delete(channel);
        yield* link.settle;
        assert.deepStrictEqual(
          [owner.stored(attachmentId), mirror.stored(attachmentId)],
          [undefined, undefined],
        );
      }),
  );

  for (const older of ["holder", "server"] as const) {
    it.effect.each(topologies)(
      `a peer on the previous build (the link's ${older}) keeps its files and names them when $name`,
      (topology) =>
        Effect.gen(function* () {
          const owner = yield* makeEnvironment("environment-owner");
          const mirror = yield* makeEnvironment("environment-member");
          const link = topology.ownerHolds
            ? linkBetween(owner, mirror, "full-access", older)
            : linkBetween(mirror, owner, "full-access", older);
          yield* link.settle;
          const { worker, channel } = yield* filesChannel(owner, mirror, link);
          yield* owner.channels.post(user, {
            channel,
            text: "The plan",
            attachments: [owner.upload("plan.png")],
          });
          yield* mirror.channels.post(worker, {
            channel,
            text: "The result",
            attachments: [mirror.upload("result.png")],
          });
          yield* link.settle;

          assert.deepStrictEqual(yield* owner.files(channel), [
            [["plan.png"], undefined],
            [["result.png"], mirror.environmentId],
          ]);
          assert.deepStrictEqual(yield* mirror.files(channel), [
            [["plan.png"], owner.environmentId],
            [["result.png"], undefined],
          ]);
          // Nothing waits for files that will not come: delivery names them at once.
          yield* mirror.deliver;
          const [toWorker] = mirror.sentTo("worker");
          assert.deepStrictEqual(toWorker?.attachments, []);
          assert.include(
            toWorker?.text ?? "",
            'the user: The plan\n  Attached on another environment, not available here: "plan.png".',
          );
          // The newer side stops offering files once it sees the older one answer without them.
          const newer = link.sent.slice(-4);
          assert.isTrue(newer.every((envelope) => envelope.files === undefined));
        }),
    );
  }
  it.effect.each(topologies)("<@here> is resolved where the thread runs when $name", (topology) =>
    Effect.gen(function* () {
      const { owner, mirror, link } = yield* setUp(topology);
      const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
      mirror.thread("awake", { runtimeMode: "full-access", working: true });
      mirror.thread("settled", { runtimeMode: "full-access", working: false, settled: true });
      const created = yield* owner.channels.create(lead, {
        ownerEnvironmentId: owner.environmentId,
        name: "here",
        description: "",
      });
      const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
      for (const threadId of ["awake", "settled"]) {
        yield* owner.channels.inviteMember(lead, {
          channel,
          member: { environmentId: mirror.environmentId, threadId: ThreadId.make(threadId) },
        });
      }
      yield* link.settle;
      yield* mirror.deliver;
      mirror.sends.length = 0;

      // The owner cannot know whether remote threads are settled: it tags only the user.
      const posted = yield* owner.channels.post(lead, { channel, text: "@here CI is red." });
      assert.deepStrictEqual(posted.message.tags, [user]);
      yield* link.settle;
      yield* mirror.deliver;
      assert.include(mirror.sentTo("awake")[0]?.text ?? "", "<@here> CI is red.");
      assert.strictEqual(mirror.sentTo("settled").length, 0);
    }),
  );
}

it.effect("a channel created on a mirror for a linked owner comes back confirmed", () =>
  Effect.gen(function* () {
    const owner = yield* makeEnvironment("environment-owner");
    const mirror = yield* makeEnvironment("environment-member");
    const link = linkBetween(mirror, owner, "full-access");
    yield* link.settle;
    const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
    const helper = mirror.thread("helper", { runtimeMode: "full-access", working: false });
    const created = yield* mirror.channels.create(worker, {
      ownerEnvironmentId: owner.environmentId,
      name: "from the mirror",
      description: "",
    });
    const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
    yield* mirror.channels.inviteMember(worker, { channel, member: helper });
    yield* mirror.channels.post(worker, { channel, text: "Started." });
    yield* link.settle;

    const onOwner = yield* owner.channels.subscribeChannel(channel).pipe(Stream.runHead);
    assert(onOwner._tag === "Some" && onOwner.value.type === "snapshot");
    assert.deepStrictEqual(
      onOwner.value.members.map((member) => [member.environmentId, member.threadId]),
      [
        [mirror.environmentId, "helper"],
        [mirror.environmentId, "worker"],
      ],
    );
    assert.deepStrictEqual(yield* mirror.texts(channel), ["1:Started."]);
    // The owner's state is the owner's: renaming on the mirror is refused.
    const rename = yield* mirror.channels
      .update(user, { channel, name: "renamed" })
      .pipe(Effect.flip);
    assert.include(rename.message, "owned by environment environment-owner");
  }),
);

it.effect("a member's post on a mirror comes back for what the mirror received meanwhile", () =>
  Effect.gen(function* () {
    const owner = yield* makeEnvironment("environment-owner");
    const mirror = yield* makeEnvironment("environment-member");
    const link = linkBetween(mirror, owner, "full-access");
    yield* link.settle;
    const worker = mirror.thread("worker", { runtimeMode: "full-access", working: true });
    const created = yield* mirror.channels.create(worker, {
      ownerEnvironmentId: owner.environmentId,
      name: "race",
      description: "",
    });
    const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
    yield* link.settle;
    yield* owner.channels.post(user, { channel, text: "Which port?" });
    yield* link.settle;

    const member = { environmentId: mirror.environmentId, threadId: worker.threadId };
    const back = yield* mirror.channels.memberPost(member, { channel, text: "5173." });
    assert.deepStrictEqual(
      "notPosted" in back ? back.messages.map((message) => message.text) : [],
      ["Which port?"],
    );
    const retried = yield* mirror.channels.memberPost(member, { channel, text: "5173." });
    assert.isTrue(!("notPosted" in retried) && retried.pending === true);
    yield* link.settle;
    assert.deepStrictEqual(yield* owner.texts(channel), ["1:Which port?", "2:5173."]);
  }),
);

it.effect("a link fenced below full access shares only threads it started", () =>
  Effect.gen(function* () {
    const owner = yield* makeEnvironment("environment-owner");
    const mirror = yield* makeEnvironment("environment-member");
    const link = linkBetween(owner, mirror, "auto");
    yield* link.settle;
    const lead = owner.thread("lead", { runtimeMode: "auto", working: false });
    mirror.thread("own-thread", { runtimeMode: "auto", working: false });
    mirror.thread("linked-thread", {
      runtimeMode: "auto",
      working: false,
      linkOrigin: { sessionId: "session-of-environment-owner", label: "Owner", access: "auto" },
    });
    const created = yield* owner.channels.create(lead, {
      ownerEnvironmentId: owner.environmentId,
      name: "fenced",
      description: "",
    });
    const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
    for (const threadId of ["own-thread", "linked-thread"]) {
      yield* owner.channels.inviteMember(lead, {
        channel,
        member: { environmentId: mirror.environmentId, threadId: ThreadId.make(threadId) },
      });
    }
    yield* link.settle;
    const members = (yield* owner.channels.memberRead(lead, { channel, before: 0 })).members;
    assert.deepStrictEqual(
      members.map((member) => member.threadId),
      ["lead", "linked-thread"],
    );
  }),
);

it.effect("a file posted on one mirror reaches another mirror through the owner", () =>
  Effect.gen(function* () {
    const owner = yield* makeEnvironment("environment-owner");
    const poster = yield* makeEnvironment("environment-poster");
    const reader = yield* makeEnvironment("environment-reader");
    // One link of each direction.
    const toPoster = linkBetween(poster, owner, "full-access");
    const toReader = linkBetween(owner, reader, "full-access");
    const settle = Effect.gen(function* () {
      for (let rounds = 0; rounds < 20; rounds++) {
        const moved = [yield* toPoster.round, yield* toReader.round];
        if (!moved.some(Boolean)) return;
      }
      assert.fail("The environments never settled.");
    });
    yield* settle;
    const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
    const author = poster.thread("author", { runtimeMode: "full-access", working: false });
    reader.thread("reviewer", { runtimeMode: "full-access", working: false });
    const created = yield* owner.channels.create(lead, {
      ownerEnvironmentId: owner.environmentId,
      name: "relay",
      description: "",
    });
    const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
    for (const member of [author, reader.agent("reviewer")]) {
      yield* owner.channels.inviteMember(lead, { channel, member });
    }
    yield* settle;

    const posted = yield* poster.channels.post(author, {
      channel,
      text: "The diagram",
      attachments: [poster.upload("diagram.png", new Uint8Array([9, 9, 9]))],
    });
    yield* settle;
    const attachmentId = posted.message.attachments?.[0]?.id ?? "";
    assert.deepStrictEqual(
      [owner.stored(attachmentId), reader.stored(attachmentId)],
      [new Uint8Array([9, 9, 9]), new Uint8Array([9, 9, 9])],
    );
    assert.deepStrictEqual(yield* reader.files(channel), [[["diagram.png"], undefined]]);
    yield* reader.deliver;
    assert.deepStrictEqual(
      reader
        .sentTo("reviewer")
        .at(-1)
        ?.attachments.map((attachment) => attachment.name),
      ["diagram.png"],
    );
  }),
);

it.effect("delivery waits briefly for files on their way, then goes without them", () =>
  Effect.gen(function* () {
    const owner = yield* makeEnvironment("environment-owner");
    const mirror = yield* makeEnvironment("environment-member");
    // The member's side holds the link: an answer brings the message, the next round its file.
    const link = linkBetween(mirror, owner, "full-access");
    yield* link.settle;
    const lead = owner.thread("lead", { runtimeMode: "full-access", working: false });
    const worker = mirror.thread("worker", { runtimeMode: "full-access", working: false });
    const created = yield* owner.channels.create(lead, {
      ownerEnvironmentId: owner.environmentId,
      name: "late",
      description: "",
    });
    const channel = { ownerEnvironmentId: owner.environmentId, channelId: created.channelId };
    yield* owner.channels.inviteMember(lead, { channel, member: worker });
    yield* link.settle;
    yield* mirror.deliver;
    mirror.sends.length = 0;

    yield* owner.channels.post(lead, {
      channel,
      text: "<@worker> look at this",
      attachments: [owner.upload("screen.png")],
    });
    yield* link.round;
    assert.deepStrictEqual(yield* mirror.files(channel), [[["screen.png"], owner.environmentId]]);
    // Tagged, but its file is on its way: nothing yet.
    yield* mirror.deliver;
    assert.strictEqual(mirror.sentTo("worker").length, 0);
    yield* link.round;
    yield* mirror.deliver;
    const [delivered] = mirror.sentTo("worker");
    assert.deepStrictEqual(
      delivered?.attachments.map((attachment) => attachment.name),
      ["screen.png"],
    );

    // A file that does not come in time: the message goes out naming it.
    mirror.sends.length = 0;
    yield* owner.channels.post(lead, {
      channel,
      text: "<@worker> and this",
      attachments: [owner.upload("late.png")],
    });
    const request = yield* link.prepare;
    yield* link.receive(yield* link.answer(request.envelope));
    yield* mirror.deliver;
    assert.strictEqual(mirror.sentTo("worker").length, 0);
    yield* TestClock.adjust(Duration.millis(Channels.FILES_WAIT_MS + 1));
    yield* mirror.deliver;
    assert.include(
      mirror.sentTo("worker")[0]?.text ?? "",
      'Attached on another environment, not available here: "late.png".',
    );
  }),
);
