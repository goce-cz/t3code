import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  channelMemberKey,
  channelMemberTitle,
  channelReadMarkers,
  channelReaderStanding,
  channelMessageDisplay,
  messageTagsUser,
  reactionByUser,
  withLegacyTagMentions,
  type ChannelMentionTarget,
  type ChannelViewState,
} from "@t3tools/client-runtime/state/channels";
import {
  isUnknownUnionMember,
  type ChannelFormerMember,
  type ChannelMember,
  type ChannelMemberRef,
  ChannelReactionKind,
  type ChannelMessage,
  type ChannelMessageId,
  type ContextMenuItem,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { select, T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, PinIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, type MouseEvent } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useQuietThreadShell } from "~/state/entities";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadAvatar, type ThreadAvatarStatus } from "../ThreadAvatar";
import { ChannelUserAvatar } from "./ChannelAvatar";
import { useChannelMemberStatuses } from "./channelMemberStatus";
import { channelMentionMarkdown, renderChannelMention } from "./ChannelMention";
import { ChannelMessageAttachments } from "./ChannelMessageAttachments";
import { ChannelReactionPicker, ChannelReactionPills } from "./ChannelReactions";

export type ChannelReactHandler = (
  message: ChannelMessage,
  kind: ChannelReactionKind,
  mine: boolean,
) => void;

export type ChannelPinHandler = (message: ChannelMessage, pinned: boolean) => void;

/** A message to bring into view and briefly highlight; a new `nonce` asks again. */
export interface ChannelMessageReveal {
  readonly messageId: ChannelMessageId;
  readonly nonce: number;
}

export function ChannelMessageList(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: string;
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** The user's posts waiting for the channel's owner, shown after the messages. */
  readonly pendingPosts: ReadonlyArray<ChannelMessage>;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  readonly timestampFormat: TimestampFormat;
  readonly deliveryHeld: boolean;
  readonly canReact: boolean;
  readonly onReact: ChannelReactHandler;
  /** Ids of the pinned messages. */
  readonly pinnedIds: ReadonlySet<ChannelMessageId>;
  readonly onPin: ChannelPinHandler;
  readonly reveal: ChannelMessageReveal | null;
  readonly canLoadOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly onAtEndChange: (atEnd: boolean) => void;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const { onAtEndChange } = props;
  const latestSeq = props.messages.at(-1)?.seq ?? 0;
  const names = { members: props.members, formerMembers: props.formerMembers };
  const markers = channelReadMarkers(props.messages, props.members);
  const statuses = useChannelMemberStatuses(props.environmentId, props.members);
  const pendingIds = new Set(props.pendingPosts.map((message) => message.id));
  const rows =
    props.pendingPosts.length === 0
      ? props.messages
      : [
          ...props.messages,
          ...props.pendingPosts.filter(
            (pending) => !props.messages.some((message) => message.id === pending.id),
          ),
        ];
  const listRef = useRef<LegendListRef | null>(null);
  const revealIndex =
    props.reveal === null ? -1 : rows.findIndex((row) => row.id === props.reveal?.messageId);
  const scrollToReveal = useEffectEvent(() => {
    if (revealIndex < 0) return;
    void listRef.current?.scrollToIndex({ index: revealIndex, viewPosition: 0.3, animated: true });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the virtual list to a pinned message once its row is loaded
  useEffect(() => {
    scrollToReveal();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs for each request and again when older history brings the row in
  }, [props.reveal?.nonce, revealIndex]);
  const attachList = (list: LegendListRef | null) => {
    listRef.current = list;
    if (!list) return;
    const state = list.getState();
    onAtEndChange(state.isAtEnd);
    return state.listen("isAtEnd", onAtEndChange);
  };
  if (rows.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        <T>No messages yet. Mention a member with @ to ask it something.</T>
      </div>
    );
  }
  return (
    <LegendList<ChannelMessage>
      ref={attachList}
      data={rows}
      // Rows re-render on this, not on the closure: markers move without the messages changing.
      extraData={{
        markers,
        statuses,
        names,
        latestSeq,
        deliveryHeld: props.deliveryHeld,
        pendingIds,
        canReact: props.canReact,
        pinnedIds: props.pinnedIds,
        revealed: props.reveal?.messageId,
      }}
      keyExtractor={(message) => message.id}
      estimatedItemSize={72}
      initialScrollAtEnd
      maintainScrollAtEnd
      maintainScrollAtEndThreshold={0.1}
      maintainVisibleContentPosition
      onStartReached={() => {
        if (props.canLoadOlder) props.onLoadOlder();
      }}
      onStartReachedThreshold={0.5}
      tabIndex={-1}
      data-workspace-focus-default
      showsHorizontalScrollIndicator={false}
      className="scrollbar-gutter-both h-full min-h-0 flex-1 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]"
      ListHeaderComponent={
        props.loadingOlder ? (
          <div className="flex justify-center py-3">
            <Spinner size="sm" />
          </div>
        ) : (
          <div className="h-4" />
        )
      }
      ListFooterComponent={<div className="h-4" />}
      renderItem={({ item }) => (
        <ChannelMessageRow
          environmentId={props.environmentId}
          channelId={props.channelId}
          message={item}
          authorTitle={
            !isUnknownUnionMember(item.author) && item.author.kind === "agent"
              ? channelMemberTitle(names, item.author)
              : null
          }
          authorStatus={
            !isUnknownUnionMember(item.author) && item.author.kind === "agent"
              ? (statuses.get(channelMemberKey(item.author)) ?? null)
              : null
          }
          names={names}
          readers={pendingIds.has(item.id) ? null : (markers.get(item.seq) ?? null)}
          pending={pendingIds.has(item.id)}
          canReact={props.canReact && !pendingIds.has(item.id)}
          onReact={props.onReact}
          pinned={props.pinnedIds.has(item.id)}
          onPin={props.onPin}
          highlighted={props.reveal?.messageId === item.id}
          latestSeq={latestSeq}
          deliveryHeld={props.deliveryHeld}
          timestampFormat={props.timestampFormat}
          onOpenMember={props.onOpenMember}
        />
      )}
    />
  );
}

function ChannelMessageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: string;
  readonly message: ChannelMessage;
  readonly authorTitle: string | null;
  readonly authorStatus: ThreadAvatarStatus | null;
  readonly names: Pick<ChannelViewState, "members" | "formerMembers">;
  readonly readers: ReadonlyArray<ChannelMember> | null;
  readonly pending: boolean;
  readonly canReact: boolean;
  readonly onReact: ChannelReactHandler;
  readonly pinned: boolean;
  readonly onPin: ChannelPinHandler;
  readonly highlighted: boolean;
  readonly latestSeq: number;
  readonly deliveryHeld: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const { message } = props;
  const author = isUnknownUnionMember(message.author) ? null : message.author;
  const agent =
    author?.kind === "agent"
      ? { environmentId: author.environmentId, threadId: author.threadId }
      : null;
  const authorName =
    author?.kind === "user"
      ? gt({ context: "the user, as the author of a channel message" })`You`
      : (props.authorTitle ?? gt`Former member`);
  const tagsUser = messageTagsUser(message);
  const mentionContext = {
    environmentId: props.environmentId,
    names: props.names,
    tags: message.tags,
    onOpenMember: props.onOpenMember,
  };
  const nameOf = (target: ChannelMentionTarget) =>
    target.kind === "user"
      ? gt({ context: "a tag of the user in a channel message" })`@you`
      : target.kind === "channel"
        ? gt({ context: "a mention that notifies every member of a channel" })`@channel`
        : target.kind === "here"
          ? gt({ context: "a mention that notifies every channel member not settled" })`@here`
          : `@${channelMemberTitle(props.names, { threadId: target.threadId }) ?? target.threadId}`;
  const display = channelMessageDisplay(message);
  const body = channelMentionMarkdown(withLegacyTagMentions(display.text, message), nameOf);
  const editedAt =
    display.editedAt === null
      ? null
      : formatChatTimestampTooltip(display.editedAt, props.timestampFormat, m);
  const editedLabel =
    editedAt === null
      ? null
      : display.withdrawn
        ? gt`Withdrawn ${{ time: editedAt }}`
        : gt`Edited ${{ time: editedAt }}`;
  const canPin = props.canReact && !display.withdrawn;
  const togglePin = () => props.onPin(message, !props.pinned);
  const react = (kind: ChannelReactionKind, mine: boolean) => props.onReact(message, kind, mine);
  // Hover reveals the picker; touch screens and narrow windows get this menu instead.
  const openActions = (event: MouseEvent<HTMLButtonElement>) => {
    const api = readLocalApi();
    if (!api) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const reactions = message.reactions ?? [];
    const items: ContextMenuItem<ChannelReactionKind | "pin">[] = [
      ...ChannelReactionKind.literals.map((kind) => ({
        id: kind,
        label: gt`${select(
          { kind },
          {
            thumbs_up: "Thumbs up",
            check: "Check mark",
            thumbs_down: "Thumbs down",
            other: "React",
          },
        )}`,
        checked: reactions.some((reaction) => reaction.kind === kind && reactionByUser(reaction)),
      })),
      ...(canPin
        ? [
            {
              id: "pin" as const,
              label: props.pinned ? gt`Unpin from channel` : gt`Pin to channel`,
              icon: props.pinned ? "pin-off" : "pin",
              separatorBefore: true,
            },
          ]
        : []),
    ];
    void api.contextMenu
      .show(items, { x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event))
      .then((clicked) => {
        if (clicked === null) return;
        if (clicked === "pin") togglePin();
        else react(clicked, items.find((item) => item.id === clicked)?.checked === true);
      });
  };
  const openAgent = agent
    ? trigger((intent) => props.onOpenMember(agent, intent), {
        panel: agent.environmentId === props.environmentId,
      })
    : null;
  return (
    <div className="chat-content-lane px-4">
      <div
        className={cn(
          "group/message relative flex gap-3 rounded-lg px-2 py-2",
          tagsUser && "bg-warning/5",
          props.highlighted && "bg-info/12",
          props.canReact && "max-sm:pe-9 pointer-coarse:pe-9",
          props.pending && "opacity-60",
        )}
      >
        {agent ? (
          <button
            type="button"
            className="h-fit cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={gt`Open ${{ name: authorName }}`}
            {...openAgent}
          >
            <ThreadAvatar threadId={agent.threadId} size="message" status={props.authorStatus} />
          </button>
        ) : (
          <ChannelUserAvatar />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            {agent ? (
              <button
                type="button"
                dir="auto"
                className="cursor-pointer truncate text-sm font-semibold text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                {...openAgent}
              >
                {authorName}
              </button>
            ) : (
              <span dir="auto" className="truncate text-sm font-semibold text-foreground">
                {authorName}
              </span>
            )}
            {props.pending ? (
              <span className="shrink-0 text-xs text-muted-foreground italic">
                <T context="a channel message waiting for the channel's owner to accept it">
                  Sending…
                </T>
              </span>
            ) : null}
            <time
              dateTime={message.createdAt}
              aria-label={formatChatTimestampTooltip(message.createdAt, props.timestampFormat, m)}
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
            >
              {formatDayAwareTimestamp(
                message.createdAt,
                props.timestampFormat,
                undefined,
                undefined,
                m,
              )}
            </time>
            {props.pinned ? (
              <SharedTooltipTrigger
                label={gt`Pinned to the channel`}
                side="top"
                render={
                  <span
                    aria-label={gt`Pinned to the channel`}
                    className="shrink-0 self-center text-muted-foreground"
                  />
                }
              >
                <PinIcon aria-hidden className="size-3" />
              </SharedTooltipTrigger>
            ) : null}
            {editedLabel === null || display.withdrawn ? null : (
              <SharedTooltipTrigger
                label={editedLabel}
                side="top"
                render={
                  <span
                    aria-label={editedLabel}
                    className="shrink-0 text-xs text-muted-foreground"
                  />
                }
              >
                <T context="marks a channel message its author changed after posting it">
                  (edited)
                </T>
              </SharedTooltipTrigger>
            )}
          </div>
          {display.withdrawn ? (
            <p className="text-sm text-muted-foreground italic">
              <SharedTooltipTrigger
                label={editedLabel}
                side="top"
                render={<span aria-label={editedLabel ?? undefined} />}
              >
                <T context="a channel message its author took back">Message withdrawn</T>
              </SharedTooltipTrigger>
            </p>
          ) : (
            <ChatMarkdown
              text={body.markdown}
              cwd={undefined}
              environmentId={props.environmentId}
              lineBreaks
              renderContextReference={renderChannelMention(body.targets, mentionContext)}
            />
          )}
          <ChannelMessageAttachments
            environmentId={props.environmentId}
            channelId={props.channelId}
            message={message}
          />
          <ChannelReactionPills
            reactions={message.reactions ?? []}
            names={props.names}
            canReact={props.canReact}
            onToggle={react}
          />
        </div>
        {props.canReact ? (
          <>
            <ChannelReactionPicker
              reactions={message.reactions ?? []}
              onToggle={react}
              pinned={props.pinned}
              onTogglePin={canPin ? togglePin : undefined}
            />
            <button
              type="button"
              aria-label={gt`Message actions`}
              aria-haspopup="menu"
              className="absolute end-1 top-1 hidden size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring max-sm:flex pointer-coarse:flex"
              onClick={openActions}
            >
              <EllipsisIcon aria-hidden className="size-4" />
            </button>
          </>
        ) : null}
        {props.readers ? (
          <div className="flex shrink-0 -space-x-1 self-end">
            {props.readers.map((reader) => (
              <ChannelReadMarker
                key={channelMemberKey(reader)}
                environmentId={props.environmentId}
                reader={reader}
                latestSeq={props.latestSeq}
                deliveryHeld={props.deliveryHeld}
                onOpenMember={props.onOpenMember}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ChannelReadMarker(props: {
  readonly environmentId: EnvironmentId;
  readonly reader: ChannelMember;
  readonly latestSeq: number;
  readonly deliveryHeld: boolean;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const { reader } = props;
  const ref = { environmentId: reader.environmentId, threadId: reader.threadId };
  const shell = useQuietThreadShell(scopeThreadRef(reader.environmentId, reader.threadId));
  const name = reader.title;
  const standing = channelReaderStanding({
    lastReadSeq: reader.lastReadSeq,
    latestSeq: props.latestSeq,
    deliveryHeld: props.deliveryHeld,
    thread: shell,
  });
  const label =
    standing === "caught-up"
      ? gt`${{ name }} has read everything`
      : standing === "held"
        ? gt`Delivery is on hold. ${{ name }} gets newer messages after you release it.`
        : standing === "archived"
          ? gt`${{ name }} is archived and gets no messages.`
          : standing === "working"
            ? gt`${{ name }} is working. It gets newer messages when it finishes, or at once if tagged.`
            : standing === "settled"
              ? gt`${{ name }} is settled. It gets newer messages when someone tags it.`
              : gt`${{ name }} has not received the newer messages yet`;
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          className="cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-ring"
          {...trigger((intent) => props.onOpenMember(ref, intent), {
            panel: reader.environmentId === props.environmentId,
          })}
        />
      }
      label={label}
      side="top"
    >
      <ThreadAvatar threadId={reader.threadId} size="marker" />
    </SharedTooltipTrigger>
  );
}
