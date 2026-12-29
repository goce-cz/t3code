import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";

import { collectAssistantCitations } from "./assistantCitations.ts";

/**
 * A channel message quoting another one is plain Markdown: a blockquote whose first line links to
 * the source, `> [Analyst](t3-channel-message:12?from=thread-1):`, then the quoted lines. A client
 * or agent that does not know it still reads a quote attributed to its author.
 */
const QUOTE_HREF = "t3-channel-message:";
const WORD_JOINER = "⁠";
const ATTRIBUTION =
  /^> ?\[((?:\\.|[^\\\]\n])*)\]\(t3-channel-message:(\d{1,15})(?:\?from=([^\s)]+))?\):?[ \t]*$/;

export type ChannelQuoteAuthor =
  | { readonly kind: "user" }
  | { readonly kind: "thread"; readonly threadId: string };

export interface ChannelQuoteSource {
  readonly seq: number;
  readonly author: ChannelQuoteAuthor | null;
  /** The author's name when quoted, for readers that cannot resolve `author`. */
  readonly name: string;
}

export interface ChannelQuote extends ChannelQuoteSource {
  readonly text: string;
}

/**
 * Quoted text tags no one: a word joiner after each `@` (and between `<` and `@`) keeps tokens,
 * bare keywords and handles from reading as mentions, while the text looks the same.
 */
function inertChannelMentions(text: string): string {
  return text
    .replaceAll("<@", `<${WORD_JOINER}@`)
    .replace(/(?<![\p{L}\p{N}_.])@(?=[\p{L}\p{N}_])/gu, `@${WORD_JOINER}`);
}

const escapeQuoted = (text: string) =>
  text
    .replace(/[\\`*_[\]<>~|]/g, "\\$&")
    .replace(/^([ \t]*)([#+-])/gm, "$1\\$2")
    .replace(/^([ \t]*\d+)([.)])/gm, "$1\\$2");

const unescapeQuoted = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, "$1");

const quotedLines = (text: string) =>
  escapeQuoted(inertChannelMentions(text.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "")))
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`));

export function formatChannelQuote(quote: ChannelQuote): string {
  const from =
    quote.author === null
      ? ""
      : `?from=${encodeURIComponent(quote.author.kind === "user" ? "user" : quote.author.threadId)}`;
  const name = escapeQuoted(inertChannelMentions(quote.name.replace(/\s+/g, " ").trim()));
  return [`> [${name}](${QUOTE_HREF}${quote.seq}${from}):`, ...quotedLines(quote.text)].join("\n");
}

function decodeAuthor(from: string | undefined): ChannelQuoteAuthor | null {
  if (from === undefined) return null;
  try {
    const value = decodeURIComponent(from);
    return value === "user" ? { kind: "user" } : { kind: "thread", threadId: value };
  } catch {
    return null;
  }
}

/** The quotes written in `text`, each with the span of its whole blockquote. */
export function findChannelQuotes(
  text: string,
): ReadonlyArray<{ readonly quote: ChannelQuote; readonly start: number; readonly end: number }> {
  const found: Array<{ quote: ChannelQuote; start: number; end: number }> = [];
  const lines = text.split("\n");
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const start = offset;
    offset += line.length + 1;
    const match = ATTRIBUTION.exec(line);
    if (match === null) continue;
    const body: string[] = [];
    let end = start + line.length;
    while (index + 1 < lines.length && /^>( |$)/.test(lines[index + 1]!)) {
      index += 1;
      const next = lines[index]!;
      body.push(next.replace(/^> ?/, ""));
      end = offset + next.length;
      offset += next.length + 1;
    }
    found.push({
      quote: {
        seq: Number(match[2]),
        author: decodeAuthor(match[3]),
        name: unescapeQuoted(match[1]!),
        text: unescapeQuoted(body.join("\n")),
      },
      start,
      end,
    });
  }
  return found;
}

/**
 * `text` with each quote's blockquote replaced by `render`'s line; what follows a quote, its
 * comment, starts on the next line.
 */
export function replaceChannelQuotes(
  text: string,
  render: (quote: ChannelQuote) => string,
): string {
  const quotes = findChannelQuotes(text);
  if (quotes.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const { quote, start, end } of quotes) {
    result += `${text.slice(cursor, start)}${render(quote)}`;
    cursor = end;
    while (text[cursor] === "\n") cursor += 1;
    if (cursor < text.length) result += "\n";
  }
  return result + text.slice(cursor);
}

/** A quote on one line, for previews and notifications: `Analyst: "the quoted words"`. */
export const channelQuotesAsPlainText = (text: string) =>
  replaceChannelQuotes(
    text,
    (quote) => `${quote.name}: ${JSON.stringify(quote.text.replace(/\s+/g, " ").trim())}`,
  );

/**
 * A composer draft as a channel message: each citation chip becomes a quote of its source message
 * with its comment after it. A citation `sourceOf` does not place is quoted without a source.
 */
export function channelMessageWithCitations(
  text: string,
  sourceOf: (citation: AssistantCitation) => ChannelQuoteSource | null,
): string {
  const citations = collectAssistantCitations(text);
  if (citations.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const { citation, start, end } of citations) {
    parts.push(text.slice(cursor, start));
    const source = sourceOf(citation);
    const quote =
      source === null
        ? quotedLines(citation.text).join("\n")
        : formatChannelQuote({ ...source, text: citation.text });
    parts.push(citation.comment === undefined ? quote : `${quote}\n\n${citation.comment}`);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join("\n\n");
}
