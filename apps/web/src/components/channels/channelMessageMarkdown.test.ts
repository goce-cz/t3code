import type { ChannelMentionTarget } from "@t3tools/client-runtime/state/channels";
import { readAloudText } from "@t3tools/shared/read-aloud";
import { expect, it } from "vite-plus/test";

import { channelMentionMarkdown } from "./channelMessageMarkdown";

const nameOf = (target: ChannelMentionTarget) =>
  target.kind === "thread" ? "@Release_bot" : `@${target.kind === "user" ? "you" : target.kind}`;

it("reads mentions aloud by the names their chips show, and keeps code as written", () => {
  const { markdown, targets } = channelMentionMarkdown(
    "<@thread-1> and <@user>, check `<@channel>` before [asking <@here>](https://example.com).",
    nameOf,
  );
  expect(targets).toEqual([{ kind: "thread", threadId: "thread-1" }, { kind: "user" }]);
  expect(readAloudText(markdown, true)).toBe(
    "@Release_bot and @you, check <@channel> before asking @here.",
  );
});
