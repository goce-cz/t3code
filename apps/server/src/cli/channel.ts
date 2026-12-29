import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "./config.ts";
import { printJson, readMessageArgument, reportThreadErrors, withThreadTools } from "./thread.ts";

const asFlag = Flag.String("as").pipe(
  Flag.withDescription('The app the posts are marked with in the channel: "via <name>".'),
  Flag.withDefault("t3 channel cli"),
);

const seqFlag = (name: string, description: string) =>
  Flag.Int(name).pipe(Flag.withDescription(description), Flag.optional);

const channelReadCommand = Command.make("read", {
  ...projectLocationFlags,
  channel: Argument.String("channel").pipe(
    Argument.withDescription("Channel as #name or id. Leave out to list the channels."),
    Argument.optional,
  ),
  thread: seqFlag("thread", "Read the thread under the message with this seq."),
  before: seqFlag("before", "Page back: messages before this seq."),
}).pipe(
  Command.withDescription(
    "List channels, or read a channel's pinned and newest messages, as JSON.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { baseDir: flags.baseDir, json: true, clientLabel: "t3 channel cli" },
      Effect.fn("cli.channel.read")(function* (tools) {
        return yield* printJson(
          yield* tools.call(
            "t3_channel_read",
            {
              ...Option.match(flags.channel, {
                onNone: () => ({}),
                onSome: (channel) => ({ channel }),
              }),
              ...Option.match(flags.thread, {
                onNone: () => ({}),
                onSome: (thread) => ({ thread }),
              }),
              ...Option.match(flags.before, {
                onNone: () => ({}),
                onSome: (before) => ({ before }),
              }),
            },
            Schema.Unknown,
          ),
        );
      }),
    ).pipe(reportThreadErrors),
  ),
);

const channelPostCommand = Command.make("post", {
  ...projectLocationFlags,
  channel: Argument.String("channel").pipe(Argument.withDescription("Channel as #name or id.")),
  message: Argument.String("message").pipe(
    Argument.withDescription("The message, or - to read it from stdin."),
  ),
  replyTo: seqFlag("reply-to", "Post as a reply in the thread of the message with this seq."),
  amends: Flag.String("amends").pipe(
    Flag.withDescription("Replace the text of a message this app posted, by message id."),
    Flag.optional,
  ),
  pin: Flag.Boolean("pin").pipe(Flag.withDescription("Pin the message."), Flag.withDefault(false)),
  as: asFlag,
}).pipe(
  Command.withDescription(
    "Post to a channel as the user, marked as sent through an app. Agents in the channel see the mark.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const text = yield* readMessageArgument(flags.message);
      yield* withThreadTools(
        { baseDir: flags.baseDir, json: true, clientLabel: flags.as },
        Effect.fn("cli.channel.post")(function* (tools) {
          return yield* printJson(
            yield* tools.call(
              "t3_channel_post",
              {
                channel: flags.channel,
                text,
                ...Option.match(flags.replyTo, {
                  onNone: () => ({}),
                  onSome: (replyTo) => ({ replyTo }),
                }),
                ...Option.match(flags.amends, {
                  onNone: () => ({}),
                  onSome: (amends) => ({ amends }),
                }),
                ...(flags.pin ? { pin: true } : {}),
              },
              Schema.Unknown,
            ),
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const channelCommand = Command.make("channel").pipe(
  Command.withDescription("Read channels and post to them on the running server."),
  Command.withSubcommands([channelReadCommand, channelPostCommand]),
);
