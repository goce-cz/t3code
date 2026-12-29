import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { serializeAssistantCitation } from "./assistantCitations.ts";
import {
  channelMessageWithCitations,
  channelQuotesAsPlainText,
  findChannelQuotes,
  replaceChannelQuotes,
} from "./channelQuotes.ts";

const citation = (messageId: string, text: string, comment?: string): AssistantCitation => ({
  version: 1,
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("channel-1"),
  messageId: MessageId.make(messageId),
  text,
  start: 0,
  end: text.length,
  prefix: "",
  suffix: "",
  ...(comment === undefined ? {} : { comment }),
});

const sources = {
  "message-12": { seq: 12, author: { kind: "thread", threadId: "thread-a" }, name: "Analyst" },
  "message-7": { seq: 7, author: { kind: "user" }, name: "the user" },
} as const;
const sourceOf = (cited: AssistantCitation) =>
  sources[cited.messageId as keyof typeof sources] ?? null;

describe("channel quotes", () => {
  it("sends citations as Markdown quotes that read back as written", () => {
    const quoted = "Keep *invoice* numbers per-year.\n\n1. [draft] `a\\b` > c";
    const draft = `${serializeAssistantCitation(citation("message-12", quoted, "Agreed, <@thread-b> please do it"))} and ${serializeAssistantCitation(citation("message-7", "ship it"))} `;
    const text = channelMessageWithCitations(draft, sourceOf);

    expect(text).toBe(
      [
        "> [Analyst](t3-channel-message:12?from=thread-a):",
        "> Keep \\*invoice\\* numbers per-year.",
        ">",
        "> 1\\. \\[draft\\] \\`a\\\\b\\` \\> c",
        "",
        "Agreed, <@thread-b> please do it",
        "",
        "and",
        "",
        "> [the user](t3-channel-message:7?from=user):",
        "> ship it",
      ].join("\n"),
    );
    expect(findChannelQuotes(text).map(({ quote }) => quote)).toEqual([
      { seq: 12, author: { kind: "thread", threadId: "thread-a" }, name: "Analyst", text: quoted },
      { seq: 7, author: { kind: "user" }, name: "the user", text: "ship it" },
    ]);
    expect(
      replaceChannelQuotes(text, (quote) => `> [${quote.seq}] ${JSON.stringify(quote.name)}`),
    ).toBe('> [12] "Analyst"\nAgreed, <@thread-b> please do it\n\nand\n\n> [7] "the user"');
  });

  it("keeps mentions in the quoted text from tagging anyone", () => {
    const text = channelMessageWithCitations(
      serializeAssistantCitation(citation("message-12", "@channel ask <@thread-b> or @here")),
      sourceOf,
    );
    expect(text).not.toMatch(/<@|@(?:channel|here|thread)/);
    expect(findChannelQuotes(text)[0]?.quote.text.replaceAll("⁠", "")).toBe(
      "@channel ask <@thread-b> or @here",
    );
  });

  it("quotes a citation it cannot place without a source, and reads as plain text", () => {
    const text = channelMessageWithCitations(
      `See ${serializeAssistantCitation(citation("elsewhere", "two\nlines", "why?"))}`,
      sourceOf,
    );
    expect(text).toBe("See\n\n> two\n> lines\n\nwhy?");
    expect(
      channelQuotesAsPlainText(
        channelMessageWithCitations(
          serializeAssistantCitation(citation("message-12", "a\nb", "ok")),
          sourceOf,
        ),
      ),
    ).toBe('Analyst: "a b"\nok');
  });
});
