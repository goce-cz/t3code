import {
  channelMemberTitle,
  channelMessageDisplay,
  channelMessagePreview,
  withLegacyTagMentions,
  type ChannelMentionTarget,
  type ChannelViewState,
} from "@t3tools/client-runtime/state/channels";
import { isUnknownUnionMember } from "@t3tools/contracts/baseSchemas";
import type { ChannelPin } from "@t3tools/contracts/channel";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PinIcon, PinOffIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { ThreadAvatar } from "../ThreadAvatar";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ChannelUserAvatar } from "./ChannelAvatar";
import type { ChannelReactHandler } from "./ChannelMessageList";
import { ChannelReactionPills } from "./ChannelReactions";

/**
 * The channel's pinned messages under its header, shown only when there are any. Collapsed it
 * names the newest pin; expanded it lists them all, newest first. A pin opens its message.
 */
export function ChannelPinnedBar(props: {
  readonly pins: ReadonlyArray<ChannelPin>;
  readonly names: Pick<ChannelViewState, "members" | "formerMembers">;
  readonly timestampFormat: TimestampFormat;
  readonly canEdit: boolean;
  readonly onOpen: (pin: ChannelPin) => void;
  readonly onUnpin: (pin: ChannelPin) => void;
  readonly onReact: ChannelReactHandler;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const newest = props.pins[0];
  if (newest === undefined) return null;
  const count = props.pins.length;
  const nameOf = (target: ChannelMentionTarget) =>
    target.kind === "user"
      ? gt({ context: "a tag of the user in a channel message" })`@you`
      : target.kind === "channel"
        ? gt({ context: "a mention that notifies every member of a channel" })`@channel`
        : target.kind === "here"
          ? gt({ context: "a mention that notifies every channel member not settled" })`@here`
          : `@${channelMemberTitle(props.names, { threadId: target.threadId }) ?? target.threadId}`;
  const preview = (pin: ChannelPin) =>
    channelMessagePreview(
      withLegacyTagMentions(channelMessageDisplay(pin.message).text, pin.message),
      nameOf,
    );
  const participantName = (participant: ChannelPin["pinnedBy"]) =>
    isUnknownUnionMember(participant)
      ? gt`Former member`
      : participant.kind === "user"
        ? gt({ context: "the user, as the author of a channel message" })`You`
        : (channelMemberTitle(props.names, participant) ?? gt`Former member`);
  const summary = gt({ context: "how many messages are pinned to a channel" })`${{ count }} pinned`;

  return (
    <div className="shrink-0 border-b border-border bg-background">
      <div className="chat-content-lane px-4">
        <button
          type="button"
          aria-expanded={expanded}
          className="flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => setExpanded((open) => !open)}
        >
          <PinIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="shrink-0 font-medium text-foreground tabular-nums">{summary}</span>
          {expanded ? null : (
            <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">
              {preview(newest)}
            </span>
          )}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "ms-auto size-3.5 shrink-0 text-muted-foreground",
              expanded && "rotate-180",
            )}
          />
        </button>
        {expanded ? (
          <ul className="max-h-[min(45vh,20rem)] overflow-y-auto overscroll-y-contain pb-1.5">
            {props.pins.map((pin) => {
              const { message } = pin;
              const author = isUnknownUnionMember(message.author) ? null : message.author;
              const pinnedLabel = gt`Pinned by ${{ name: participantName(pin.pinnedBy) }}, ${{
                time: formatChatTimestampTooltip(pin.pinnedAt, props.timestampFormat, m),
              }}`;
              return (
                <li
                  key={message.id}
                  className="flex items-start gap-1 rounded-md hover:bg-accent/50"
                >
                  <div className="min-w-0 flex-1 py-1.5 ps-2">
                    <button
                      type="button"
                      className="flex w-full min-w-0 cursor-pointer items-start gap-2 text-start focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => props.onOpen(pin)}
                    >
                      {author?.kind === "agent" ? (
                        <ThreadAvatar threadId={author.threadId} size="row" />
                      ) : (
                        <ChannelUserAvatar size="row" />
                      )}
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span
                            dir="auto"
                            className="truncate text-xs font-semibold text-foreground"
                          >
                            {author === null ? gt`Former member` : participantName(author)}
                          </span>
                          <SharedTooltipTrigger
                            label={pinnedLabel}
                            side="top"
                            render={
                              <time
                                dateTime={message.createdAt}
                                aria-label={pinnedLabel}
                                className="shrink-0 text-xs text-muted-foreground tabular-nums"
                              />
                            }
                          >
                            {formatDayAwareTimestamp(
                              message.createdAt,
                              props.timestampFormat,
                              undefined,
                              undefined,
                              m,
                            )}
                          </SharedTooltipTrigger>
                        </span>
                        <span dir="auto" className="truncate text-sm text-foreground">
                          {preview(pin)}
                        </span>
                      </span>
                    </button>
                    <div className="ps-7">
                      <ChannelReactionPills
                        reactions={message.reactions ?? []}
                        names={props.names}
                        canReact={props.canEdit}
                        onToggle={(kind, mine) => props.onReact(message, kind, mine)}
                      />
                    </div>
                  </div>
                  {props.canEdit ? (
                    <div className="shrink-0 pt-1 pe-1">
                      <SharedTooltipTrigger
                        label={gt`Unpin from channel`}
                        side="top"
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={gt`Unpin from channel`}
                            onClick={() => props.onUnpin(pin)}
                          />
                        }
                      >
                        <PinOffIcon aria-hidden />
                      </SharedTooltipTrigger>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
