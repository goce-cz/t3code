import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ChannelSyncEnvelope } from "@t3tools/contracts/channel";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as Channels from "./ChannelService.ts";

/** How long the called side holds an exchange open while neither side has anything; tests shorten it. */
export const SyncWait = Context.Reference<Duration.Duration>("t3/channels/ChannelSync/SyncWait", {
  // Under the ~100 s that tunnels and proxies allow a request.
  defaultValue: () => Duration.seconds(50),
});

const MAX_BACKOFF = Duration.minutes(5);
/** A link whose peer cannot sync channels is asked again this much later. */
const UNSUPPORTED_RECHECK = Duration.minutes(10);
const LINKS_RECHECK = Duration.minutes(1);

const encodeEnvelope = Schema.encodeEffect(ChannelSyncEnvelope);

/**
 * The called side of one exchange: applies what the caller sent, then answers with what the
 * caller lacks. When neither carries anything it waits for a change here first, so the caller's
 * next call is a long poll and changes on this side reach it without the caller polling.
 */
export const exchange = Effect.fn("ChannelSync.exchange")(function* (
  peer: Channels.ChannelPeer,
  envelope: ChannelSyncEnvelope,
) {
  const channels = yield* Channels.ChannelService;
  const received = yield* channels.sync.receive(peer, envelope);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const changed = yield* channels.sync.nextChange;
      const answer = yield* channels.sync.prepare(peer, received.carry);
      if (received.content || answer.content) return answer.envelope;
      yield* changed.pipe(Effect.timeoutOption(yield* SyncWait));
      // Nothing was asked for (asking is content), but a caller that takes files still does.
      const wants = received.carry.wants === undefined ? undefined : [];
      return (yield* channels.sync.prepare(peer, { refused: [], wants })).envelope;
    }),
  );
});

/**
 * One loop per link this environment holds: export, call `t3_channel_sync` there, import. The
 * holder drives both directions, whichever side owns a channel. All progress is in the channel
 * database, so a restart or a dropped exchange only repeats data the other side skips.
 */
export const followLinks = Effect.gen(function* () {
  const channels = yield* Channels.ChannelService;
  const links = yield* PeerLinks.PeerLinks;
  const client = yield* PeerMcpClient.PeerMcpClient;
  const scope = yield* Scope.Scope;
  const following = new Set<EnvironmentId>();

  /** One exchange; false once the link is gone. */
  const round = (environmentId: EnvironmentId, carried: { carry: Channels.ChannelSyncCarry }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const link = yield* links.get(environmentId);
        if (Option.isNone(link)) return false;
        if (link.value.access === "read-only") {
          yield* Effect.sleep(UNSUPPORTED_RECHECK);
          return true;
        }
        const peer: Channels.ChannelPeer = {
          environmentId,
          direction: "outgoing",
          access: link.value.access,
        };
        const changed = yield* channels.sync.nextChange;
        const { envelope, content } = yield* channels.sync.prepare(peer, carried.carry);
        const call = client.call({
          environmentId,
          tool: "t3_channel_sync",
          arguments: (yield* encodeEnvelope(envelope)) as unknown as Record<string, unknown>,
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: ChannelSyncEnvelope,
        });
        // While the other side long-polls, a change here starts the next exchange at once.
        const answer = content
          ? Option.some(yield* call)
          : yield* Effect.raceFirst(
              call.pipe(Effect.asSome),
              changed.pipe(Effect.as(Option.none())),
            );
        if (Option.isNone(answer)) return true;
        carried.carry = (yield* channels.sync.receive(peer, answer.value)).carry;
        return true;
      }),
    );

  const follow = Effect.fn("ChannelSync.follow")(function* (environmentId: EnvironmentId) {
    const carried = { carry: Channels.initialSyncCarry };
    let supported = false;
    let failures = 0;
    const once = Effect.gen(function* () {
      if (!supported) {
        const resolved = yield* links.resolve(environmentId);
        if (resolved.capabilities.channelSync !== true) {
          yield* Effect.sleep(UNSUPPORTED_RECHECK);
          return true;
        }
        supported = true;
      }
      const linked = yield* round(environmentId, carried);
      failures = 0;
      return linked;
    }).pipe(
      // Backs off like a remote task's follower; a revoked or expired link waits to be renewed.
      Effect.catch((error) =>
        Effect.logInfo("Channel sync with a linked environment failed", {
          environmentId,
          error: error.message,
        }).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              supported = false;
              // The peer may come back as another build: offer files again.
              carried.carry = { refused: carried.carry.refused, wants: [] };
              failures += 1;
              return Effect.sleep(
                Duration.min(Duration.times(Duration.seconds(2), 2 ** (failures - 1)), MAX_BACKOFF),
              );
            }),
          ),
          Effect.as(true),
        ),
      ),
    );
    yield* once.pipe(Effect.repeat({ while: (linked) => linked }));
  });

  const followNew = links.names.pipe(
    Effect.flatMap((names) =>
      Effect.forEach(
        names,
        ({ environmentId }) =>
          following.has(environmentId)
            ? Effect.void
            : Effect.sync(() => following.add(environmentId)).pipe(
                Effect.andThen(
                  follow(environmentId).pipe(
                    Effect.ensuring(Effect.sync(() => following.delete(environmentId))),
                    Effect.forkIn(scope),
                  ),
                ),
              ),
        { discard: true },
      ),
    ),
    Effect.catch((error) => Effect.logWarning("Could not list links for channel sync", { error })),
  );

  yield* forkParked(followNew.pipe(Effect.repeat(Schedule.spaced(LINKS_RECHECK)), Effect.asVoid));
});
