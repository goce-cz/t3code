import {
  CHANNEL_MENTION_CONTEXT_KIND,
  splitChannelMentions,
  type ChannelMentionTarget,
} from "@t3tools/client-runtime/state/channels";
import {
  formatComposerContextHref,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

const escapeMarkdown = (text: string) => text.replace(/[\\`*_[\]<>]/g, "\\$&");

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
