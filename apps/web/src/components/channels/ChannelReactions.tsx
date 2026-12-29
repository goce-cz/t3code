import {
  channelMemberTitle,
  reactionByUser,
  type ChannelViewState,
} from "@t3tools/client-runtime/state/channels";
import {
  ChannelReactionKind,
  type ChannelParticipant,
  type ChannelReaction,
} from "@t3tools/contracts/channel";
import { select, useGT, useMessages } from "gt-react";
import { useRef, useState, type ComponentType, type MouseEvent } from "react";
import {
  CheckIcon,
  CircleQuestionMarkIcon,
  CopyIcon,
  EllipsisIcon,
  PinIcon,
  PinOffIcon,
  ReplyIcon,
  SmilePlusIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  Volume2Icon,
} from "lucide-react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Lucide has no shrug, so that one is the emoji in its own colours.
function ShrugGlyph(props: { readonly className?: string | undefined }) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex items-center justify-center leading-none", props.className)}
    >
      🤷
    </span>
  );
}

const REACTION_ICONS: Record<
  ChannelReactionKind,
  ComponentType<{ readonly className?: string | undefined }>
> = {
  thumbs_up: ThumbsUpIcon,
  check: CheckIcon,
  thumbs_down: ThumbsDownIcon,
  shrug: ShrugGlyph,
  question: CircleQuestionMarkIcon,
};

// Check takes the surrounding text colour; the shrug emoji brings its own.
const REACTION_COLORS: Record<ChannelReactionKind, string> = {
  thumbs_up: "text-success",
  check: "",
  thumbs_down: "text-destructive",
  shrug: "",
  question: "text-info",
};

export type ChannelReactionToggle = (kind: ChannelReactionKind, mine: boolean) => void;

/**
 * One pill per kind under a message: its symbol and count; the user's own is highlighted. Its
 * tooltip lists who reacted and whether each reaction has reached the message's author yet.
 */
export function ChannelReactionPills(props: {
  readonly reactions: ReadonlyArray<ChannelReaction>;
  readonly names: Pick<ChannelViewState, "members" | "formerMembers">;
  readonly canReact: boolean;
  readonly onToggle: ChannelReactionToggle;
}) {
  const gt = useGT();
  const nameOf = (reactor: ChannelParticipant) =>
    reactor.kind === "user"
      ? gt({ context: "the user, in a list of who reacted to a channel message" })`you`
      : (channelMemberTitle(props.names, reactor) ?? gt`former member`);
  if (props.reactions.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {props.reactions.map((reaction) => {
        const Icon = REACTION_ICONS[reaction.kind];
        const mine = reactionByUser(reaction);
        const names = reaction.by.map(nameOf).join(", ");
        const reactors = (
          <ul className="flex flex-col gap-0.5">
            {reaction.by.map((reactor) => (
              <li
                key={
                  reactor.kind === "user" ? "user" : `${reactor.environmentId}:${reactor.threadId}`
                }
                className="flex items-center gap-1"
              >
                <span dir="auto" className="truncate">
                  {nameOf(reactor)}
                </span>
                {reactor.delivered === undefined ? null : (
                  <span className="shrink-0 opacity-60">
                    {reactor.delivered
                      ? gt({
                          context: "after a name: this reaction has reached the message's author",
                        })`· delivered`
                      : gt({
                          context:
                            "after a name: this reaction has not reached the message's author yet",
                        })`· not delivered yet`}
                  </span>
                )}
              </li>
            ))}
          </ul>
        );
        const label = gt`${{ names }} reacted with ${select(
          { kind: reaction.kind },
          {
            thumbs_up: "thumbs up",
            check: "a check mark",
            thumbs_down: "thumbs down",
            shrug: "a shrug",
            question: "a question mark",
            other: "a reaction",
          },
        )}`;
        return (
          <SharedTooltipTrigger
            key={reaction.kind}
            label={reactors}
            side="top"
            render={
              <button
                type="button"
                aria-label={label}
                aria-pressed={mine}
                disabled={!props.canReact}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs font-medium tabular-nums focus-visible:outline-2 focus-visible:outline-ring",
                  mine
                    ? "border-info/40 bg-info/12 text-info-foreground"
                    : "border-border bg-muted/40 text-muted-foreground",
                  props.canReact && "cursor-pointer hover:bg-accent hover:text-foreground",
                )}
                onClick={() => props.onToggle(reaction.kind, mine)}
              />
            }
          >
            <Icon className={cn("size-3.5 text-xs", REACTION_COLORS[reaction.kind])} />
            {reaction.by.length}
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}

/**
 * Reply, a picker with the reactions, pin or unpin, copy and read aloud, offered while the pointer is over a
 * message or focus is inside it. Touch screens and narrow windows get the message's actions button
 * instead.
 */
export function ChannelReactionPicker(props: {
  readonly reactions: ReadonlyArray<ChannelReaction>;
  /** Absent where the user cannot react. */
  readonly onToggle?: ChannelReactionToggle | undefined;
  /** Whether the message is pinned. */
  readonly pinned?: boolean | undefined;
  /** Absent where the message cannot be pinned. */
  readonly onTogglePin?: (() => void) | undefined;
  /** Absent where the message takes no replies. */
  readonly onReply?: (() => void) | undefined;
  /** The message as it reads, to copy; absent where there is nothing to copy. */
  readonly copyText?: string | undefined;
  /** Absent where the message is not read aloud. */
  readonly readAloud?:
    | { readonly label: string; readonly reading: boolean; readonly toggle: () => Promise<void> }
    | null
    | undefined;
  /** Opens the message's full menu; absent where the bar already holds every action. */
  readonly onMore?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}) {
  const { onToggle, readAloud } = props;
  const [reacting, setReacting] = useState(false);
  const gt = useGT();
  const replyLabel = gt({ context: "verb, answers a channel message in its thread" })`Reply`;
  const pinLabel = props.pinned ? gt`Unpin from channel` : gt`Pin to channel`;
  const PinToggleIcon = props.pinned ? PinOffIcon : PinIcon;
  return (
    <div
      role="toolbar"
      aria-label={gt`React to this message`}
      className={cn(
        "absolute end-2 top-1 z-10 flex gap-0.5 rounded-md border bg-popover p-0.5 opacity-0 shadow-xs transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 max-sm:hidden pointer-coarse:hidden",
        // The picker is portalled out of the message, so the bar must not fade under it.
        reacting && "opacity-100",
      )}
    >
      {props.onReply === undefined ? null : (
        <SharedTooltipTrigger
          label={replyLabel}
          side="top"
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-micro"
              aria-label={replyLabel}
              onClick={props.onReply}
            />
          }
        >
          <ReplyIcon aria-hidden />
        </SharedTooltipTrigger>
      )}
      {onToggle === undefined ? null : (
        <Popover open={reacting} onOpenChange={setReacting}>
          <SharedTooltipTrigger
            label={gt`Add a reaction`}
            side="top"
            render={
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-micro"
                    aria-label={gt`Add a reaction`}
                  />
                }
              />
            }
          >
            <SmilePlusIcon aria-hidden />
          </SharedTooltipTrigger>
          <PopoverPopup align="end" side="top" padding="compact">
            <div className="flex items-center gap-0.5">
              {ChannelReactionKind.literals.map((kind) => {
                const Icon = REACTION_ICONS[kind];
                const mine = props.reactions.some(
                  (reaction) => reaction.kind === kind && reactionByUser(reaction),
                );
                const label = gt`${select(
                  { kind },
                  {
                    thumbs_up: "Thumbs up",
                    check: "Check mark",
                    thumbs_down: "Thumbs down",
                    shrug: "Shrug",
                    question: "Question mark",
                    other: "React",
                  },
                )}`;
                return (
                  <SharedTooltipTrigger
                    key={kind}
                    label={label}
                    side="top"
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={label}
                        aria-pressed={mine}
                        onClick={() => {
                          setReacting(false);
                          onToggle(kind, mine);
                        }}
                      />
                    }
                  >
                    <Icon className={cn("text-base", REACTION_COLORS[kind])} />
                  </SharedTooltipTrigger>
                );
              })}
            </div>
          </PopoverPopup>
        </Popover>
      )}
      {props.onTogglePin === undefined ? null : (
        <SharedTooltipTrigger
          label={pinLabel}
          side="top"
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-micro"
              aria-label={pinLabel}
              aria-pressed={props.pinned === true}
              onClick={props.onTogglePin}
            />
          }
        >
          <PinToggleIcon aria-hidden />
        </SharedTooltipTrigger>
      )}
      {props.copyText === undefined ? null : <ChannelCopyButton text={props.copyText} />}
      {readAloud ? (
        <SharedTooltipTrigger
          label={readAloud.label}
          side="top"
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-micro"
              aria-label={readAloud.label}
              aria-pressed={readAloud.reading}
              onClick={() => void readAloud.toggle()}
            />
          }
        >
          <Volume2Icon aria-hidden />
        </SharedTooltipTrigger>
      ) : null}
      {props.onMore === undefined ? null : (
        <SharedTooltipTrigger
          label={gt`More actions`}
          side="top"
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-micro"
              aria-label={gt`More actions`}
              aria-haspopup="menu"
              onClick={props.onMore}
            />
          }
        >
          <EllipsisIcon aria-hidden />
        </SharedTooltipTrigger>
      )}
    </div>
  );
}

/** Copies a message, as the thread's copy button does, sized for the message's action bar. */
function ChannelCopyButton(props: { readonly text: string }) {
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error: Error) => showAnchoredCopyErrorToast(ref, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  const label = isCopied ? gt`Copied` : gt`Copy message`;
  return (
    <SharedTooltipTrigger
      label={label}
      side="top"
      render={
        <Button
          ref={ref}
          type="button"
          variant="ghost"
          size="icon-micro"
          aria-label={label}
          onClick={() => copyToClipboard(props.text)}
        />
      }
    >
      {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
    </SharedTooltipTrigger>
  );
}
