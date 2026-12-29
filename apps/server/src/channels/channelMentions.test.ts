import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatChannelQuote } from "@t3tools/shared/channelQuotes";

import { channelMentionTags, channelTextFor, normalizeChannelMentions } from "./channelMentions.ts";

const environmentId = EnvironmentId.make("environment-local");
const member = (threadId: string) => ({ environmentId, threadId: ThreadId.make(threadId) });
const agent = (threadId: string) => ({ kind: "agent" as const, ...member(threadId) });
const user = { kind: "user" as const };
const members = [member("thread:lead"), member("thread:lead-2"), member("thread:peer")];
const ids = members.map((entry) => entry.threadId);

it("writes bare mentions of the user, the channel and exact member ids as tokens", () => {
  assert.strictEqual(
    normalizeChannelMentions(
      "@user, @Channel, @here: ask @thread:lead-2 and @thread:lead. Not @users, a@user.com, @hereby, @thread:other, <@User> or <@HERE>.",
      ids,
    ),
    "<@user>, <@channel>, <@here>: ask <@thread:lead-2> and <@thread:lead>. Not @users, a@user.com, @hereby, @thread:other, <@user> or <@here>.",
  );
});

it("tags the mentioned members and the user once each, never the author or a non-member", () => {
  assert.deepStrictEqual(
    channelMentionTags(
      "<@thread:peer> <@user> <@thread:peer> <@thread:other> <@thread:lead>",
      agent("thread:lead"),
      members,
    ),
    [agent("thread:peer"), user],
  );
});

it("expands <@channel> to every other member, and the user when an agent wrote it", () => {
  assert.deepStrictEqual(channelMentionTags("<@channel>", agent("thread:peer"), members), [
    user,
    agent("thread:lead"),
    agent("thread:lead-2"),
  ]);
  assert.deepStrictEqual(
    channelMentionTags("<@channel>", user, members),
    members.map((entry) => ({ kind: "agent", ...entry })),
  );
});

it("expands <@here> like <@channel>, but only to the members not settled", () => {
  const awake = (entry: { threadId: string }) => entry.threadId !== "thread:lead-2";
  assert.deepStrictEqual(channelMentionTags("<@here>", agent("thread:peer"), members, awake), [
    user,
    agent("thread:lead"),
  ]);
  assert.deepStrictEqual(channelMentionTags("<@here>", user, members), []);
});

it("shows the reader its own mention as <@you>", () => {
  assert.strictEqual(
    channelTextFor("<@thread:lead> and <@thread:lead-2>", member("thread:lead")),
    "<@you> and <@thread:lead-2>",
  );
});

it("tags no one a quote mentions, and whoever its comment mentions", () => {
  const text = normalizeChannelMentions(
    `${formatChannelQuote({
      seq: 4,
      author: { kind: "thread", threadId: "thread:peer" },
      name: "Peer",
      text: "@user, @channel, <@thread:lead> and @thread:lead-2",
    })}\n\nPlease answer @thread:peer`,
    ids,
  );
  assert.deepStrictEqual(channelMentionTags(text, user, members), [agent("thread:peer")]);
});
