import {
  type ChannelMemberRef,
  type ChannelMessage,
  type ChannelParticipant,
  channelMentionPattern,
} from "@t3tools/contracts";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A bare mention stands alone: not inside a word, an address or a token.
const BARE_BEFORE = String.raw`(?<![\p{L}\p{N}_.<@])`;
const BARE_AFTER = String.raw`(?![\p{L}\p{N}_-])`;
const BARE_KEYWORD = new RegExp(`${BARE_BEFORE}@(user|channel|here)${BARE_AFTER}`, "giu");

/**
 * Writes the lenient forms agents use as tokens: bare `@user`, `@channel` and `@here`, and `@threadId`
 * for a current member's exact thread id. Keyword tokens are lowercased.
 */
export function normalizeChannelMentions(
  text: string,
  memberThreadIds: ReadonlyArray<string>,
): string {
  let next = text
    .replace(channelMentionPattern(), (token, target: string) => {
      const keyword = target.toLowerCase();
      return keyword === "user" || keyword === "channel" || keyword === "here"
        ? `<@${keyword}>`
        : token;
    })
    .replace(BARE_KEYWORD, (_, keyword: string) => `<@${keyword.toLowerCase()}>`);
  // Longest first, so an id that prefixes another does not take its mention.
  for (const threadId of [...memberThreadIds].toSorted((a, b) => b.length - a.length)) {
    next = next.replace(
      new RegExp(`${BARE_BEFORE}@${escapeRegExp(threadId)}${BARE_AFTER}`, "gu"),
      `<@${threadId}>`,
    );
  }
  return next;
}

const participantKey = (participant: ChannelParticipant) =>
  participant.kind === "user"
    ? "user"
    : `${participant.environmentId}\u0000${participant.threadId}`;

/**
 * Who the tokens in `text` tag, in order and once each, never the author. `<@channel>` tags every
 * member, and the user too when an agent writes it; `<@here>` likewise, but only the members
 * `here` accepts (not settled, known here). A thread that is not a member is no tag.
 */
export function channelMentionTags(
  text: string,
  author: ChannelParticipant,
  members: ReadonlyArray<ChannelMemberRef>,
  here: (member: ChannelMemberRef) => boolean = () => false,
): ReadonlyArray<ChannelParticipant> {
  const tags = new Map<string, ChannelParticipant>();
  const add = (participant: ChannelParticipant) => {
    const key = participantKey(participant);
    if (key !== participantKey(author) && !tags.has(key)) tags.set(key, participant);
  };
  for (const [, target] of text.matchAll(channelMentionPattern())) {
    if (target === "user") add({ kind: "user" });
    else if (target === "channel" || target === "here") {
      if (author.kind === "agent") add({ kind: "user" });
      for (const member of members) {
        if (target === "channel" || here(member)) add({ kind: "agent", ...member });
      }
    } else {
      const member = members.find((candidate) => candidate.threadId === target);
      if (member !== undefined) add({ kind: "agent", ...member });
    }
  }
  return [...tags.values()];
}

/** Channel text as `reader` sees it: its own mention reads `<@you>`. No reader: an outside app. */
export function channelTextFor(text: string, reader: ChannelMemberRef | undefined): string {
  return reader === undefined ? text : text.replaceAll(`<@${reader.threadId}>`, "<@you>");
}

/** How much of a root's first line a reply line quotes. */
const ROOT_PREVIEW_CHARS = 60;

/** A root as a reply line quotes it: its first line, mentions as the reader reads them. */
function channelRootPreview(root: ChannelMessage, reader: ChannelMemberRef | undefined): string {
  const text = root.amendment?.text ?? root.text;
  if (text === "") return "(withdrawn)";
  const first = channelTextFor(text, reader)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find((line) => line !== "");
  if (first === undefined) return '""';
  return JSON.stringify(
    first.length > ROOT_PREVIEW_CHARS ? `${first.slice(0, ROOT_PREVIEW_CHARS).trimEnd()}…` : first,
  );
}

/** The thread a reply answers, as agents read it: `[12] "first line"`; undefined for others. */
export function channelReplyTarget(
  message: ChannelMessage,
  root: ChannelMessage | undefined,
  reader: ChannelMemberRef | undefined,
): string | undefined {
  if (message.replyTo === undefined) return undefined;
  const quoted = root === undefined ? "" : ` ${channelRootPreview(root, reader)}`;
  return `[${message.replyTo.seq}]${quoted}`;
}

/** What a reply line carries after its author: ` ↳ reply to [12] "…"`. */
export function channelReplyAnnotation(
  message: ChannelMessage,
  root: ChannelMessage | undefined,
  reader: ChannelMemberRef,
): string {
  const target = channelReplyTarget(message, root, reader);
  return target === undefined ? "" : ` ↳ reply to ${target}`;
}
