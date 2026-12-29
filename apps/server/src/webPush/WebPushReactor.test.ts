import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { channelNotificationTag, threadNotificationTag } from "@t3tools/shared/notificationTags";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  layerTestSecrets,
  makeBrowserKeys,
  makeFakePushService,
} from "../../testkit/WebPushFixtures.ts";
import * as Channels from "../channels/ChannelService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WebPushReactor from "./WebPushReactor.ts";
import * as WebPushService from "./WebPushService.ts";

const environmentId = EnvironmentId.make("environment-local");
const THREAD_ID = ThreadId.make("thread-full-a");
const PROJECT_ID = ProjectId.make("project");
const NOW = "2026-12-18T12:00:00.000Z";

const project: Project = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace",
  defaultModelSelection: null,
  scripts: [],
  createdAt: NOW,
  updatedAt: NOW,
  deletedAt: null,
};

const waitingShell: OrchestrationV2ThreadShell = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Fix the login",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  activeRunId: null,
  latestVisibleMessage: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  lastVisitedAt: null,
  deletedAt: null,
  branch: null,
  linkedPullRequest: null,
  status: "running",
  activityRunStatus: "running",
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request-1"),
    kind: "command",
    createdAt: DateTime.makeUnsafe(NOW),
  },
  pendingBackgroundTasks: [],
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  createdAt: DateTime.makeUnsafe(NOW),
  updatedAt: DateTime.makeUnsafe(NOW),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
};

const layer = Layer.merge(Channels.layerMemory, layerTestSecrets).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeCrypto.layerSecureRandom,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        getThreadShell: (threadId: ThreadId) =>
          Effect.succeed(
            threadId === THREAD_ID
              ? ({
                  id: threadId,
                  title: "Agent A",
                  runtimeMode: "full-access",
                } as unknown as OrchestrationV2ThreadShell)
              : null,
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    ),
  ),
);

const setup = Effect.gen(function* () {
  const service = yield* makeFakePushService;
  const push = yield* WebPushService.makeWith({
    filename: ":memory:",
    allowedHosts: ["127.0.0.1"],
  });
  const phone = makeBrowserKeys();
  yield* push.subscribe(AuthSessionId.make("session-phone"), {
    endpoint: `${service.origin}/push/phone`,
    keys: phone.keys,
  });
  const channels = yield* Channels.ChannelService;
  const reactor = yield* WebPushReactor.makeWithSources({
    threads: {
      getAgentAwarenessSnapshot: (threadId) =>
        Effect.succeed({ threads: threadId === THREAD_ID ? [waitingShell] : [] }),
      streamReactorEvents: () => Stream.empty,
    },
    projects: {
      getById: () => Effect.succeedSome(project),
      snapshot: Effect.succeed({ projects: [project], updatedAt: NOW }),
    },
    channels,
    sessions: { streamChanges: Stream.empty, listActive: () => Effect.succeed([]) },
  }).pipe(Effect.provideService(WebPushService.WebPushService, push));
  yield* reactor.start();
  const readNext = service.next.pipe(
    Effect.map((received) => JSON.parse(phone.decrypt(received.body)) as Record<string, string>),
  );
  return { service, reactor, channels, readNext };
});

describe("WebPushReactor", () => {
  it.live("pushes a thread that waits for approval once per request", () =>
    Effect.gen(function* () {
      const { service, reactor, readNext } = yield* setup;
      yield* reactor.evaluateThread(THREAD_ID);
      yield* reactor.evaluateThread(THREAD_ID);
      assert.deepStrictEqual(yield* readNext, {
        title: "Fix the login",
        body: "Approval needed · Project",
        url: `/${environmentId}/${THREAD_ID}`,
        tag: threadNotificationTag(environmentId, THREAD_ID),
      });
      assert.strictEqual(service.received.length, 1);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("pushes an agent's mention of the user, in a thread too, also in a muted channel", () =>
    Effect.gen(function* () {
      const { channels, readNext } = yield* setup;
      const created = yield* channels.create(
        { kind: "user" },
        {
          ownerEnvironmentId: environmentId,
          name: "release",
          description: "",
          permissionLevel: "full-access",
        },
      );
      const channel = { ownerEnvironmentId: environmentId, channelId: created.channelId };
      yield* channels.inviteMember(
        { kind: "user" },
        { channel, member: { environmentId, threadId: THREAD_ID } },
      );
      const agent = { kind: "agent" as const, environmentId, threadId: THREAD_ID };
      const plain = yield* channels.post(agent, { channel, text: "No mention here." });
      // A reply, even in a thread the user started, notifies only by a mention.
      yield* channels.post(agent, { channel, text: "Still none.", replyTo: plain.message.id });
      yield* channels.post(agent, {
        channel,
        text: "<@user> which branch?",
        replyTo: plain.message.id,
      });
      assert.deepStrictEqual(yield* readNext, {
        title: "#release",
        body: "@you which branch?",
        url: `/channels/${environmentId}/${created.channelId}`,
        tag: channelNotificationTag(environmentId, created.channelId),
      });

      yield* channels.setMuted(channel, true);
      yield* channels.post(agent, { channel, text: "@user still there?" });
      assert.strictEqual((yield* readNext).body, "@you still there?");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});
