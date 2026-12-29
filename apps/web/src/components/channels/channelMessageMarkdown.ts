import {
  CHANNEL_MENTION_CONTEXT_KIND,
  splitChannelMentions,
  type ChannelMentionTarget,
} from "@t3tools/client-runtime/state/channels";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ChannelQuote,
  findChannelQuotes,
  replaceChannelQuotes,
} from "@t3tools/shared/channelQuotes";
import {
  formatComposerContextHref,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

export const CHANNEL_QUOTE_CONTEXT_KIND = "channel-quote";

/**
 * Where a channel's selection toolbar and composer place a citation: the thread citation machinery
 * keys a source by environment, thread and message, and the channel stands in for the thread.
 */
export const channelCitationRef = (environmentId: EnvironmentId, channelId: string) =>
  scopeThreadRef(environmentId, ThreadId.make(channelId));

const escapeMarkdown = (text: string) => text.replace(/[\\`*_[\]<>]/g, "\\$&");

/**
 * A message as it reads, for the clipboard: mentions by the names they show and each quote as a
 * Markdown quote headed by its author, with what follows it set apart.
 */
export function channelMessageCopyText(
  text: string,
  quoteNameOf: (quote: ChannelQuote) => string,
  nameOf: (target: ChannelMentionTarget) => string,
): string {
  const quoted = replaceChannelQuotes(text, (quote) =>
    [
      `> ${quoteNameOf(quote)}:`,
      // Quoted mentions carry word joiners so they tag no one; copied, they read as names.
      ...quote.text
        .replaceAll("\u2060", "")
        .split("\n")
        .map((line) => (line === "" ? ">" : `> ${line}`)),
      "",
    ].join("\n"),
  );
  return splitChannelMentions(quoted)
    .map((segment) => (segment.kind === "text" ? segment.text : nameOf(segment.target)))
    .join("")
    .trimEnd();
}

/**
 * Raw `<@…>` would parse as HTML, so each mention becomes a context link ChatMarkdown hands back
 * to `renderContextReference`; its id is the mention's index in `targets`. Its text is the name
 * `nameOf` gives, which read aloud says. Code keeps the token as written, and a mention in a
 * link's text, which cannot hold a link, is written as that name.
 */
export function channelMentionMarkdown(
  text: string,
  nameOf: (target: ChannelMentionTarget) => string,
): {
  readonly markdown: string;
  readonly targets: ReadonlyArray<ChannelMentionTarget>;
} {
  const targets: Array<ChannelMentionTarget> = [];
  const markdown = splitChannelMentions(text)
    .map((segment) => {
      if (segment.kind === "text") return segment.text;
      if (segment.inLink) return escapeMarkdown(nameOf(segment.target));
      const href = formatComposerContextHref(
        CHANNEL_MENTION_CONTEXT_KIND,
        toComposerContextId(`m${targets.length}`),
      );
      targets.push(segment.target);
      return `[${escapeMarkdown(nameOf(segment.target))}](${href})`;
    })
    .join("");
  return { markdown, targets };
}

/**
 * Each quote's attribution line becomes a context link ChatMarkdown hands back to
 * `renderContextReference`, its id the quote's index in `quotes`; the quoted lines stay Markdown.
 */
export function channelQuoteMarkdown(
  text: string,
  nameOf: (quote: ChannelQuote) => string,
): { readonly markdown: string; readonly quotes: ReadonlyArray<ChannelQuote> } {
  const found = findChannelQuotes(text);
  let markdown = "";
  let cursor = 0;
  for (const [index, { quote, start }] of found.entries()) {
    const lineEnd = text.indexOf("\n", start);
    const href = formatComposerContextHref(
      CHANNEL_QUOTE_CONTEXT_KIND,
      toComposerContextId(`q${index}`),
    );
    markdown += `${text.slice(cursor, start)}> [${escapeMarkdown(nameOf(quote))}](${href})`;
    cursor = lineEnd === -1 ? text.length : lineEnd;
  }
  return { markdown: markdown + text.slice(cursor), quotes: found.map(({ quote }) => quote) };
}
