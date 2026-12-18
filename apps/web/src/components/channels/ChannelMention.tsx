import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  CHANNEL_MENTION_CONTEXT_KIND,
  splitChannelMentions,
  type ChannelMentionTarget,
} from "@t3tools/client-runtime/state/channels";
import {
  isUnknownUnionMember,
  type ChannelMember,
  type ChannelMemberRef,
  type ChannelMessage,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  formatComposerContextHref,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";

const MENTION_KIND = CHANNEL_MENTION_CONTEXT_KIND;

/**
 * Raw `<@…>` would parse as HTML, so each mention becomes a context link ChatMarkdown hands back
 * to `renderContextReference`; its id is the mention's index in `targets`. Code keeps the token as
 * written, and a mention in a link's text, which cannot hold a link, is written as `nameOf` says.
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
      if (segment.inLink) return nameOf(segment.target).replace(/[\\`*_[\]<>]/g, "\\$&");
      const href = formatComposerContextHref(
        MENTION_KIND,
        toComposerContextId(`m${targets.length}`),
      );
      targets.push(segment.target);
      return `[@](${href})`;
    })
    .join("");
  return { markdown, targets };
}

export function renderChannelMention(
  targets: ReadonlyArray<ChannelMentionTarget>,
  context: Omit<Parameters<typeof ChannelMention>[0], "target">,
) {
  return (reference: ChatMarkdownContextReference): ReactNode => {
    const target =
      reference.kind === MENTION_KIND ? targets[Number(reference.contextId.slice(1))] : undefined;
    return target === undefined ? reference.label : <ChannelMention target={target} {...context} />;
  };
}

const pillClassName = "rounded-sm px-0.5 font-medium box-decoration-clone";

/** A mention chip in the channel composer, in the tone the message shows a member's mention. */
export function ChannelMentionChip(props: { readonly label: string }) {
  return (
    <span dir="auto" className={cn(pillClassName, "bg-info/12 text-info-foreground")}>
      {props.label}
    </span>
  );
}

function ChannelMention(props: {
  readonly target: ChannelMentionTarget;
  readonly environmentId: EnvironmentId;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly tags: ChannelMessage["tags"];
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const { target } = props;
  if (target.kind === "user" || target.kind === "channel" || target.kind === "here") {
    return (
      <span className={cn(pillClassName, "bg-warning/16 text-warning-foreground")}>
        {target.kind === "user"
          ? gt({ context: "a tag of the user in a channel message" })`@you`
          : target.kind === "channel"
            ? gt({ context: "a mention that notifies every member of a channel" })`@channel`
            : gt({ context: "a mention that notifies every channel member not settled" })`@here`}
      </span>
    );
  }
  const member = props.members.find((candidate) => candidate.threadId === target.threadId);
  if (member !== undefined) {
    return (
      <ChannelMemberMention
        member={member}
        environmentId={props.environmentId}
        onOpenMember={props.onOpenMember}
      />
    );
  }
  const wasTagged = props.tags.some(
    (tag) => !isUnknownUnionMember(tag) && tag.kind === "agent" && tag.threadId === target.threadId,
  );
  if (wasTagged) {
    return (
      <span className={cn(pillClassName, "bg-muted text-muted-foreground")}>
        {gt`@former member`}
      </span>
    );
  }
  return (
    <ChannelThreadMentionText environmentId={props.environmentId} threadId={target.threadId} />
  );
}

function ChannelMemberMention(props: {
  readonly member: ChannelMember;
  readonly environmentId: EnvironmentId;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const trigger = useSideThreadTrigger();
  const ref = { environmentId: props.member.environmentId, threadId: props.member.threadId };
  return (
    <button
      type="button"
      dir="auto"
      className={cn(
        pillClassName,
        "inline cursor-pointer bg-info/12 text-info-foreground hover:bg-info/20 focus-visible:outline-2 focus-visible:outline-ring",
      )}
      {...trigger((intent) => props.onOpenMember(ref, intent), {
        panel: ref.environmentId === props.environmentId,
      })}
    >
      @{props.member.title}
    </button>
  );
}

/** A thread named in the text that is not a member: plain text, by title when this client knows it. */
function ChannelThreadMentionText(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const shell = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  return <span dir="auto">@{shell?.title ?? props.threadId}</span>;
}
