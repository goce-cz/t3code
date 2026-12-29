import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChannelMessage,
  type ChannelRef,
  channelMentionPattern,
} from "@t3tools/contracts/channel";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { channelQuotesAsPlainText } from "@t3tools/shared/channelQuotes";
import { channelNotificationTag, threadNotificationTag } from "@t3tools/shared/notificationTags";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SessionStore from "../auth/SessionStore.ts";
import * as Channels from "../channels/ChannelService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  type AgentAwarenessSource,
  makeAgentAwarenessPublishWorker,
  resolveAgentAwarenessRelayPublishSnapshot,
  shouldPublishAgentAwarenessEvent,
  terminalWorkSinceStart,
  waitingUser,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import * as WebPushService from "./WebPushService.ts";

// Same as the relay's confirmation: a run can end moments before its continuation starts.
const COMPLETION_CONFIRM_MS = 5_000;
const TITLE_MAX = 80;
const BODY_MAX = 140;

const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/** Mentions read as `@name` in a notification; the app renders them as pills. */
const channelMessageBody = (message: ChannelMessage) =>
  oneLine(
    channelQuotesAsPlainText(message.amendment?.text ?? message.text).replace(
      channelMentionPattern(),
      (_, target) => (target === "user" ? "@you" : `@${target}`),
    ),
    BODY_MAX,
  );

type SubagentWait = Parameters<
  typeof resolveAgentAwarenessRelayPublishSnapshot
>[0]["pendingSubagentRequest"];

export interface WebPushSources extends AgentAwarenessSource {
  readonly channels: Pick<Channels.ChannelService["Service"], "userMentions">;
  readonly sessions: Pick<SessionStore.SessionStore["Service"], "streamChanges" | "listActive">;
}

/**
 * Sends web push for what already alerts the user: the relay's agent activity decision (a wait
 * for approval or input, a finished or failed run) and agent messages that tag the user.
 */
export class WebPushReactor extends Context.Service<
  WebPushReactor,
  {
    readonly evaluateThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly announceMention: (input: {
      readonly channel: ChannelRef & { readonly name: string };
      readonly message: ChannelMessage;
    }) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/webPush/WebPushReactor") {}

/** @public */
export const makeWithSources = Effect.fn("WebPushReactor.make")(function* ({
  threads,
  projects,
  channels,
  sessions,
}: WebPushSources) {
  const push = yield* WebPushService.WebPushService;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const scope = yield* Effect.scope;
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  // The last wait or run each thread alerted for, so updates to the same one stay quiet.
  const alerted = new Map<ThreadId, string>();
  const pendingCompletions = new Map<ThreadId, { readonly key: string; readonly at: number }>();

  const readThread = (threadId: ThreadId) =>
    threads.getAgentAwarenessSnapshot(threadId).pipe(
      Effect.map((snapshot) => {
        const thread = snapshot.threads[0] ?? null;
        return thread === null || thread.archivedAt !== null ? null : thread;
      }),
      Effect.orElseSucceed(() => null),
    );

  const topLevelOf = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (current !== null && !isListedThreadLineage(current.lineage)) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readThread(parentId);
    }
    return current;
  });

  // Per event, inside the worker's span, like the evaluation below.
  const alertKey = Effect.fnUntraced(function* (
    thread: AgentAwarenessThread,
    subagentWait: SubagentWait,
  ) {
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread: Option.some(thread),
      project,
      pendingSubagentRequest: subagentWait,
    });
    const state = snapshot.state;
    if (state === null) return null;
    switch (state.phase) {
      case "waiting_for_approval":
      case "waiting_for_input":
        return {
          state,
          key: `wait:${snapshot.waitRequestId ?? `${state.phase}:${thread.latestRunId}`}`,
        };
      case "completed":
      case "failed":
        return terminalWorkSinceStart(thread, startedAt)
          ? { state, key: `${state.phase}:${thread.latestRunId}` }
          : null;
      default:
        return null;
    }
  });

  // Re-checks a completion once its confirmation window passed; set once the worker exists.
  let enqueue: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;

  // Per event, inside the worker's span.
  const evaluateUntraced = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!(yield* push.hasSubscriptions)) return;
    const thread = yield* readThread(threadId);
    if (thread === null) {
      alerted.delete(threadId);
      pendingCompletions.delete(threadId);
      return;
    }
    let target = thread;
    let subagentWait: SubagentWait = null;
    if (!isListedThreadLineage(thread.lineage)) {
      // A subagent or side chat that waits on the user alerts as its top-level thread.
      const wait = waitingUser(thread);
      const top = wait === null ? null : yield* topLevelOf(thread);
      if (wait === null || top === null) return;
      target = top;
      subagentWait = {
        child: { topLevelThreadId: top.id },
        requestId: wait.id,
        updatedAt: thread.updatedAt,
        waitsForInput: wait.waitsForInput,
      };
    }
    const alert = yield* alertKey(target, subagentWait);
    if (alert === null) {
      if (target.id === threadId) pendingCompletions.delete(target.id);
      return;
    }
    if (alerted.get(target.id) === alert.key) return;
    if (alert.state.phase === "completed") {
      const now = (yield* DateTime.now).epochMilliseconds;
      const pending = pendingCompletions.get(target.id);
      if (pending?.key !== alert.key) {
        pendingCompletions.set(target.id, { key: alert.key, at: now + COMPLETION_CONFIRM_MS });
        yield* Effect.sleep(COMPLETION_CONFIRM_MS).pipe(
          Effect.andThen(enqueue(target.id)),
          Effect.forkIn(scope),
        );
        return;
      }
      if (now < pending.at) return;
    }
    pendingCompletions.delete(target.id);
    alerted.set(target.id, alert.key);
    const urgent = alert.state.phase !== "completed";
    yield* push.notify({
      title: oneLine(alert.state.threadTitle, TITLE_MAX),
      body: oneLine(`${alert.state.headline} · ${alert.state.projectTitle}`, BODY_MAX),
      url: `/${environmentId}/${target.id}`,
      tag: threadNotificationTag(environmentId, target.id),
      urgent,
    });
  });

  const worker = yield* makeAgentAwarenessPublishWorker(evaluateUntraced);
  enqueue = worker.enqueue;

  const evaluateThread: WebPushReactor["Service"]["evaluateThread"] = (threadId) =>
    worker.enqueue(threadId).pipe(Effect.andThen(worker.drain));

  const announceMention: WebPushReactor["Service"]["announceMention"] = Effect.fn(
    "WebPushReactor.announceMention",
  )(function* ({ channel, message }) {
    yield* push.notify({
      title: oneLine(`#${channel.name}`, TITLE_MAX),
      body: channelMessageBody(message),
      url: `/channels/${environmentId}/${channel.channelId}`,
      tag: channelNotificationTag(environmentId, channel.channelId),
      urgent: true,
    });
  });

  // Waits that started before this process are not news; seed them so a restart stays quiet.
  const seedWaits = Effect.gen(function* () {
    const snapshot = yield* threads.getAgentAwarenessSnapshot(undefined, {
      completedAfter: DateTime.formatIso(DateTime.makeUnsafe(startedAt)),
    });
    for (const thread of snapshot.threads) {
      if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) continue;
      const alert = yield* alertKey(thread, null);
      if (alert !== null && alert.state.phase.startsWith("waiting")) {
        alerted.set(thread.id, alert.key);
      }
    }
  }).pipe(Effect.catch((cause) => Effect.logWarning("web push could not seed waits", { cause })));

  const start: WebPushReactor["Service"]["start"] = Effect.fn("WebPushReactor.start")(function* () {
    yield* seedWaits;
    const isForegroundItem = makeForegroundWorkTracker();
    yield* forkParked(
      Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) =>
        shouldPublishAgentAwarenessEvent(event, isForegroundItem(event))
          ? worker.enqueue(event.threadId)
          : Effect.void,
      ),
    );
    const mentions = yield* channels.userMentions;
    yield* forkParked(Stream.runForEach(mentions, announceMention));
    // A revoked or expired session's devices stop receiving; one that renews subscribes again.
    yield* forkParked(
      Stream.runForEach(sessions.streamChanges, (change) =>
        change.type !== "clientRemoved"
          ? Effect.void
          : sessions.listActive().pipe(
              Effect.flatMap((active) =>
                active.some((session) => session.sessionId === change.sessionId)
                  ? Effect.void
                  : push.removeSession(change.sessionId),
              ),
              Effect.catch((cause) =>
                Effect.logWarning("web push could not check a removed session", { cause }),
              ),
            ),
      ),
    );
  });

  return WebPushReactor.of({ evaluateThread, announceMention, start });
});

export const layer = Layer.effect(
  WebPushReactor,
  Effect.gen(function* () {
    return yield* makeWithSources({
      threads: yield* ThreadManagement.ThreadManagementService,
      projects: yield* ProjectService.ProjectService,
      channels: yield* Channels.ChannelService,
      sessions: yield* SessionStore.SessionStore,
    });
  }),
);
