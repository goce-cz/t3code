import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  channelMemberKey,
  channelMemberTitle,
  channelMessagePreview,
  channelReadMarkers,
  channelReaderStanding,
  channelMessageDisplay,
  channelTimeline,
  messageTagsUser,
  reactionByUser,
  withLegacyTagMentions,
  type ChannelMentionTarget,
  type ChannelTimelineRow,
  type ChannelViewState,
} from "@t3tools/client-runtime/state/channels";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  isUnknownUnionMember,
  type ChannelMessageId,
  type EnvironmentId,
  ThreadId,
  type UnknownUnionMember,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChannelFormerMember,
  type ChannelMember,
  type ChannelMemberRef,
  ChannelReactionKind,
  type ChannelMessage,
  type ChannelParticipant,
} from "@t3tools/contracts/channel";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { part, plural, select, T, useGT, useMessages } from "gt-react";
import {
  AtSignIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownRightIcon,
  EllipsisIcon,
  PinIcon,
  QuoteIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type MouseEvent } from "react";

import type { ChannelQuote } from "@t3tools/shared/channelQuotes";
import { contextMenuSourceOf } from "~/contextMenuSource";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import {
  clearReadAloudHover,
  hoverReadAloudWord,
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
  setReadAloudRevealer,
} from "../../speech/readAloudHighlight";
import { AssistantSelectionToolbar } from "../chat/AssistantSelectionToolbar";
import { toastReadAloudError } from "../chat/ReadAloudButton";
import { ScrollToEndButton } from "../chat/TimelineOverlays";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadAvatar, type ThreadAvatarStatus } from "../ThreadAvatar";
import { ChannelUserAvatar } from "./ChannelAvatar";
import { useChannelMemberStatuses } from "./channelMemberStatus";
import { renderChannelMention } from "./ChannelMention";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import {
  CHANNEL_QUOTE_CONTEXT_KIND,
  channelCitationRef,
  channelMessageCopyText,
  channelMentionMarkdown,
  channelQuoteMarkdown,
} from "./channelMessageMarkdown";
import { channelReadAloudScope, useChannelReadAloud } from "./channelReadAloud";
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

type Names = Pick<ChannelViewState, "members" | "formerMembers">;

/** How a channel message's author and mentions read in the list. */
function useChannelNames(names: Names) {
  const gt = useGT();
  const authorOf = (author: ChannelParticipant | UnknownUnionMember) =>
    isUnknownUnionMember(author)
      ? gt`Former member`
      : author.kind === "user"
        ? gt({ context: "the user, as the author of a channel message" })`You`
        : (channelMemberTitle(names, author) ?? gt`Former member`);
  const mentionOf = (target: ChannelMentionTarget) =>
    target.kind === "user"
      ? gt({ context: "a tag of the user in a channel message" })`@you`
      : target.kind === "channel"
        ? gt({ context: "a mention that notifies every member of a channel" })`@channel`
        : target.kind === "here"
          ? gt({ context: "a mention that notifies every channel member not settled" })`@here`
          : `@${channelMemberTitle(names, { threadId: target.threadId }) ?? target.threadId}`;
  const previewOf = (message: ChannelMessage) => {
    const display = channelMessageDisplay(message);
    return display.withdrawn
      ? gt({ context: "a channel message its author took back" })`Message withdrawn`
      : channelMessagePreview(display.text, mentionOf);
  };
  return { authorOf, mentionOf, previewOf };
}

export function ChannelMessageList(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: string;
  readonly messages: ReadonlyArray<ChannelMessage>;
  /** The user's posts waiting for the channel's owner, shown after the messages. */
  readonly pendingPosts: ReadonlyArray<ChannelMessage>;
  /** Roots of replies that are older than `messages`. */
  readonly roots: ReadonlyMap<ChannelMessageId, ChannelMessage>;
  /** Roots whose replies are shown. */
  readonly expanded: ReadonlySet<ChannelMessageId>;
  readonly onToggleThread: (root: ChannelMessage) => void;
  /** Brings a reply into view under its root, loading the root first when needed. */
  readonly onOpenReply: (reply: ChannelMessage) => void;
  readonly onReply: (message: ChannelMessage) => void;
  readonly userLastReadSeq: number;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  readonly timestampFormat: TimestampFormat;
  readonly deliveryHeld: boolean;
  readonly canReact: boolean;
  readonly onReact: ChannelReactHandler;
  /** Ids of the pinned messages. */
  readonly pinnedIds: ReadonlySet<ChannelMessageId>;
  readonly onPin: ChannelPinHandler;
  /** Edits and withdraws the user's own messages; absent where the user cannot post. */
  readonly onEdit: ((message: ChannelMessage) => void) | undefined;
  readonly onWithdraw: ((message: ChannelMessage) => void) | undefined;
  readonly reveal: ChannelMessageReveal | null;
  readonly canLoadOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly onAtEndChange: (atEnd: boolean) => void;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
  /** Cites the selection in the composer; absent where the user cannot post. */
  readonly onCite:
    | ((
        citation: AssistantCitation,
        anchor: AssistantCitationSourceAnchor,
        message: ChannelMessage,
      ) => boolean)
    | undefined;
  /** Brings the message a quote names into view. */
  readonly onOpenQuote: (seq: number) => void;
}) {
  const { onAtEndChange } = props;
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const latestSeq = props.messages.at(-1)?.seq ?? 0;
  const names = { members: props.members, formerMembers: props.formerMembers };
  const markers = channelReadMarkers(props.messages, props.members);
  const statuses = useChannelMemberStatuses(props.environmentId, props.members);
  const pendingIds = new Set(props.pendingPosts.map((message) => message.id));
  const rows = channelTimeline({
    messages: props.messages,
    pending: props.pendingPosts,
    roots: props.roots,
    expanded: props.expanded,
  });
  // A reply with a trace shows its readers there, at its place in time.
  const traced = new Set(
    rows.flatMap((row) => (row.kind === "trace" ? row.replies.map((reply) => reply.seq) : [])),
  );
  const readersOf = (replies: ReadonlyArray<ChannelMessage>) => {
    const readers = replies.flatMap((reply) => markers.get(reply.seq) ?? []);
    return readers.length === 0 ? null : readers;
  };
  const listRef = useRef<LegendListRef | null>(null);
  const revealIndex =
    props.reveal === null
      ? -1
      : rows.findIndex(
          (row) =>
            (row.kind === "message" || row.kind === "reply") &&
            row.message.id === props.reveal?.messageId,
        );
  const scrollToReveal = useEffectEvent(() => {
    if (revealIndex < 0) return;
    void listRef.current?.scrollToIndex({
      index: revealIndex,
      viewPosition: 0.3,
      animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the virtual list to a pinned message once its row is loaded
  useEffect(() => {
    scrollToReveal();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- runs for each request and again when older history brings the row in
  }, [props.reveal?.nonce, revealIndex]);
  const readAloudScope = channelReadAloudScope(props.environmentId, props.channelId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Lends the read-aloud player a way back to a message that virtualization unmounted.
  useEffect(
    () =>
      setReadAloudRevealer((id) => {
        const index = rows.findIndex(
          (row) =>
            (row.kind === "message" || row.kind === "reply") &&
            `${readAloudScope}${row.message.id}` === id,
        );
        if (index === -1) return false;
        void listRef.current?.scrollToIndex({
          index,
          viewPosition: 0.3,
          animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        });
        return true;
      }),
    [rows, readAloudScope],
  );
  const [atEnd, setAtEnd] = useState(true);
  const attachList = (list: LegendListRef | null) => {
    listRef.current = list;
    if (!list) return;
    const state = list.getState();
    const report = (isAtEnd: boolean) => {
      setAtEnd(isAtEnd);
      onAtEndChange(isAtEnd);
    };
    report(state.isAtEnd);
    return state.listen("isAtEnd", report);
  };
  if (rows.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        <T>No messages yet. Mention a member with @ to ask it something.</T>
      </div>
    );
  }
  const messageRow = (
    message: ChannelMessage,
    nested: boolean,
    readers: ReadonlyArray<ChannelMember> | null,
    answers: ChannelMessage | null | undefined,
    root: ChannelMessage | undefined,
  ) => {
    const pending = pendingIds.has(message.id);
    const author = isUnknownUnionMember(message.author) ? null : message.author;
    // A reply answers in its root's thread, and a withdrawn root takes none.
    const thread = root ?? (message.replyTo === undefined ? message : (answers ?? message));
    const canReply = props.canReact && !pending && !channelMessageDisplay(thread).withdrawn;
    const ownMessage =
      author?.kind === "user" && !pending && !channelMessageDisplay(message).withdrawn;
    const { onEdit, onWithdraw } = props;
    return (
      <ChannelMessageRow
        environmentId={props.environmentId}
        channelId={props.channelId}
        message={message}
        nested={nested}
        answers={answers}
        onOpenAnswers={() => props.onOpenReply(message)}
        authorTitle={author?.kind === "agent" ? channelMemberTitle(names, author) : null}
        authorStatus={
          author?.kind === "agent" ? (statuses.get(channelMemberKey(author)) ?? null) : null
        }
        names={names}
        readers={pending ? null : readers}
        pending={pending}
        canReact={props.canReact && !pending}
        onReact={props.onReact}
        onReply={canReply ? () => props.onReply(message) : undefined}
        onEdit={ownMessage && onEdit ? () => onEdit(message) : undefined}
        onWithdraw={ownMessage && onWithdraw ? () => onWithdraw(message) : undefined}
        pinned={props.pinnedIds.has(message.id)}
        onPin={props.onPin}
        highlighted={props.reveal?.messageId === message.id}
        latestSeq={latestSeq}
        deliveryHeld={props.deliveryHeld}
        timestampFormat={props.timestampFormat}
        onOpenMember={props.onOpenMember}
        onOpenQuote={props.onOpenQuote}
      />
    );
  };
  const onCite = props.onCite;
  const cite = (citation: AssistantCitation, anchor: AssistantCitationSourceAnchor) => {
    const message =
      props.messages.find((candidate) => candidate.id === (citation.messageId as string)) ??
      [...props.roots.values()].find(
        (candidate) => candidate.id === (citation.messageId as string),
      );
    return message !== undefined && onCite !== undefined && onCite(citation, anchor, message);
  };
  const renderRow = (row: ChannelTimelineRow) => {
    switch (row.kind) {
      case "message":
        return messageRow(
          row.message,
          false,
          markers.get(row.message.seq) ?? null,
          row.answers,
          undefined,
        );
      case "reply":
        return messageRow(
          row.message,
          true,
          traced.has(row.message.seq) ? null : (markers.get(row.message.seq) ?? null),
          undefined,
          row.root,
        );
      case "thread":
        return (
          <ChannelThreadSummary
            environmentId={props.environmentId}
            root={row.root}
            replies={row.replies}
            expanded={row.expanded}
            names={names}
            userLastReadSeq={props.userLastReadSeq}
            readers={
              row.expanded ? null : readersOf(row.replies.filter((reply) => !traced.has(reply.seq)))
            }
            latestSeq={latestSeq}
            deliveryHeld={props.deliveryHeld}
            timestampFormat={props.timestampFormat}
            onToggle={() => props.onToggleThread(row.root)}
            onOpenMember={props.onOpenMember}
          />
        );
      case "trace":
        return (
          <ChannelThreadTrace
            environmentId={props.environmentId}
            root={row.root}
            replies={row.replies}
            names={names}
            userLastReadSeq={props.userLastReadSeq}
            readers={readersOf(row.replies)}
            latestSeq={latestSeq}
            deliveryHeld={props.deliveryHeld}
            timestampFormat={props.timestampFormat}
            onOpen={() => {
              const [first] = row.replies;
              if (first) props.onOpenReply(first);
            }}
            onOpenMember={props.onOpenMember}
          />
        );
    }
  };
  return (
    <div
      ref={setViewport}
      className="relative flex min-h-0 flex-1 flex-col"
      data-assistant-citation-viewport="true"
    >
      {onCite ? (
        <AssistantSelectionToolbar
          viewport={viewport}
          isWorking={false}
          threadRef={channelCitationRef(props.environmentId, props.channelId)}
          onCite={cite}
        />
      ) : null}
      <LegendList<ChannelTimelineRow>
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
          userLastReadSeq: props.userLastReadSeq,
        }}
        keyExtractor={(row) => row.key}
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
        data-read-aloud-scroll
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
        renderItem={({ item }) => renderRow(item)}
      />
      {atEnd ? null : (
        <ScrollToEndButton
          summary={null}
          bottom={4}
          onScrollToEnd={() => void listRef.current?.scrollToEnd({ animated: true })}
        />
      )}
    </div>
  );
}

/** Up to four avatars of a thread's repliers, then how many more. */
function ChannelThreadAvatars(props: { readonly replies: ReadonlyArray<ChannelMessage> }) {
  const authors = new Map<string, ChannelParticipant>();
  for (const reply of props.replies) {
    if (isUnknownUnionMember(reply.author)) continue;
    const key = reply.author.kind === "user" ? "user" : channelMemberKey(reply.author);
    authors.set(key, reply.author);
  }
  const shown = [...authors].slice(0, 4);
  const more = authors.size - shown.length;
  return (
    <span className="flex shrink-0 items-center -space-x-1.5">
      {shown.map(([key, author]) => (
        <span key={key} className="rounded-full ring-2 ring-background">
          {author.kind === "agent" ? (
            <ThreadAvatar threadId={author.threadId} size="row" status={null} />
          ) : (
            <ChannelUserAvatar size="row" />
          )}
        </span>
      ))}
      {more > 0 ? (
        <span className="ps-2.5 text-xs text-muted-foreground tabular-nums">+{more}</span>
      ) : null}
    </span>
  );
}

function ChannelReaders(props: {
  readonly environmentId: EnvironmentId;
  readonly readers: ReadonlyArray<ChannelMember> | null;
  readonly latestSeq: number;
  readonly deliveryHeld: boolean;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  if (props.readers === null) return null;
  return (
    <div className="ms-auto flex shrink-0 -space-x-1 self-end">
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
  );
}

/** Whether replies the user has not read are among `replies`, and whether one mentions the user. */
function unreadReplies(replies: ReadonlyArray<ChannelMessage>, userLastReadSeq: number) {
  const unread = replies.filter(
    (reply) =>
      reply.seq > userLastReadSeq &&
      (isUnknownUnionMember(reply.author) || reply.author.kind !== "user"),
  );
  return { unread: unread.length > 0, mentions: unread.some(messageTagsUser) };
}

/**
 * Under a root with replies: who replied, how many and when last. It opens and closes the
 * replies; closed, it carries what the hidden replies would show: unread, a mention of the user,
 * and the read markers that sit on them.
 */
function ChannelThreadSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly root: ChannelMessage;
  readonly replies: ReadonlyArray<ChannelMessage>;
  readonly expanded: boolean;
  readonly names: Names;
  readonly userLastReadSeq: number;
  readonly readers: ReadonlyArray<ChannelMember> | null;
  readonly latestSeq: number;
  readonly deliveryHeld: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onToggle: () => void;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const count = props.replies.length;
  const last = props.replies.at(-1);
  const { unread, mentions } = unreadReplies(props.replies, props.userLastReadSeq);
  const Chevron = props.expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div className="chat-content-lane px-4">
      <div className="ms-11 flex items-center gap-2 pe-2 pb-1">
        <button
          type="button"
          aria-expanded={props.expanded}
          className={cn(
            "flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
            unread ? "font-semibold text-foreground" : "text-muted-foreground",
          )}
          onClick={props.onToggle}
        >
          <ChannelThreadAvatars replies={props.replies} />
          <span className="shrink-0 text-info">
            {gt`${plural({ count }, { one: part`${{ count }} reply`, other: part`${{ count }} replies` })}`}
          </span>
          {mentions ? (
            <AtSignIcon
              aria-label={gt`A reply mentions you`}
              className="size-3.5 shrink-0 text-warning"
            />
          ) : null}
          {last ? (
            <SharedTooltipTrigger
              label={formatChatTimestampTooltip(last.createdAt, props.timestampFormat, m)}
              side="top"
              render={
                <time
                  dateTime={last.createdAt}
                  className="min-w-0 truncate font-normal text-muted-foreground tabular-nums"
                />
              }
            >
              {gt`Last reply ${{
                time: formatDayAwareTimestamp(
                  last.createdAt,
                  props.timestampFormat,
                  undefined,
                  undefined,
                  m,
                ),
              }}`}
            </SharedTooltipTrigger>
          ) : null}
          <Chevron aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
        <span className="flex-1" />
        <ChannelReaders
          environmentId={props.environmentId}
          readers={props.readers}
          latestSeq={props.latestSeq}
          deliveryHeld={props.deliveryHeld}
          onOpenMember={props.onOpenMember}
        />
      </div>
    </div>
  );
}

/**
 * Where replies to an older root were posted: a line naming who replied and to what. It opens the
 * thread at the reply.
 */
function ChannelThreadTrace(props: {
  readonly environmentId: EnvironmentId;
  readonly root: ChannelMessage;
  readonly replies: ReadonlyArray<ChannelMessage>;
  readonly names: Names;
  readonly userLastReadSeq: number;
  readonly readers: ReadonlyArray<ChannelMember> | null;
  readonly latestSeq: number;
  readonly deliveryHeld: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly onOpen: () => void;
  readonly onOpenMember: (member: ChannelMemberRef, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { authorOf, previewOf } = useChannelNames(props.names);
  const first = props.replies[0];
  const last = props.replies.at(-1);
  if (first === undefined || last === undefined) return null;
  const root = previewOf(props.root);
  const count = props.replies.length;
  const { unread, mentions } = unreadReplies(props.replies, props.userLastReadSeq);
  return (
    <div className="chat-content-lane px-4">
      <div className="flex items-center gap-2 px-2 py-0.5">
        <button
          type="button"
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-start text-xs hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
            unread ? "text-foreground" : "text-muted-foreground",
            mentions && "bg-warning/5",
          )}
          onClick={props.onOpen}
        >
          <CornerDownRightIcon aria-hidden className="size-3.5 shrink-0" />
          <ChannelThreadAvatars replies={props.replies} />
          <span dir="auto" className="min-w-0 truncate">
            {count === 1
              ? gt`${{ name: authorOf(first.author) }} replied to ${{ root }}`
              : gt`${{ count }} replies to ${{ root }}`}
          </span>
          <SharedTooltipTrigger
            label={formatChatTimestampTooltip(last.createdAt, props.timestampFormat, m)}
            side="top"
            render={
              <time
                dateTime={last.createdAt}
                aria-label={formatChatTimestampTooltip(last.createdAt, props.timestampFormat, m)}
                className="shrink-0 text-muted-foreground tabular-nums"
              />
            }
          >
            {formatDayAwareTimestamp(
              last.createdAt,
              props.timestampFormat,
              undefined,
              undefined,
              m,
            )}
          </SharedTooltipTrigger>
        </button>
        <ChannelReaders
          environmentId={props.environmentId}
          readers={props.readers}
          latestSeq={props.latestSeq}
          deliveryHeld={props.deliveryHeld}
          onOpenMember={props.onOpenMember}
        />
      </div>
    </div>
  );
}

function ChannelMessageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: string;
  readonly message: ChannelMessage;
  /** Shown under its root, indented along the thread's guide line. */
  readonly nested: boolean;
  /** A reply shown alone, apart from its root: the root when known, else null. */
  readonly answers: ChannelMessage | null | undefined;
  readonly onOpenAnswers: () => void;
  /** Absent where the message takes no reply. */
  readonly onReply: (() => void) | undefined;
  /** Present on the user's own messages while the user can post. */
  readonly onEdit: (() => void) | undefined;
  readonly onWithdraw: (() => void) | undefined;
  readonly authorTitle: string | null;
  readonly authorStatus: ThreadAvatarStatus | null;
  readonly names: Names;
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
  readonly onOpenQuote: (seq: number) => void;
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
  const { authorOf, mentionOf, previewOf } = useChannelNames(props.names);
  const authorName = authorOf(message.author);
  const tagsUser = messageTagsUser(message);
  const mentionContext = {
    environmentId: props.environmentId,
    names: props.names,
    tags: message.tags,
    onOpenMember: props.onOpenMember,
  };
  // A thread that is not a member is named as its chip shows it, never by its id.
  const nameOf = (target: ChannelMentionTarget) =>
    target.kind === "thread" && channelMemberTitle(props.names, target) === null
      ? `@${
          readThreadShell(scopeThreadRef(props.environmentId, target.threadId))?.title ??
          gt({ context: "a mention of a thread this client does not know" })`thread`
        }`
      : mentionOf(target);
  const display = channelMessageDisplay(message);
  const quoteAuthorOf = (quote: ChannelQuote) =>
    quote.author?.kind === "user"
      ? authorOf({ kind: "user" })
      : quote.author?.kind === "thread"
        ? (channelMemberTitle(props.names, { threadId: ThreadId.make(quote.author.threadId) }) ??
          quote.name)
        : quote.name;
  const quoted = channelQuoteMarkdown(withLegacyTagMentions(display.text, message), quoteAuthorOf);
  const body = channelMentionMarkdown(quoted.markdown, nameOf);
  const renderMention = renderChannelMention(body.targets, mentionContext);
  const renderReference = (reference: ChatMarkdownContextReference) => {
    const quote =
      reference.kind === CHANNEL_QUOTE_CONTEXT_KIND
        ? quoted.quotes[Number(reference.contextId.slice(1))]
        : undefined;
    if (quote === undefined) return renderMention(reference);
    const name = quoteAuthorOf(quote);
    return (
      <button
        type="button"
        dir="auto"
        aria-label={gt`Go to the quoted message from ${{ name }}`}
        className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground not-italic hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => props.onOpenQuote(quote.seq)}
      >
        <QuoteIcon aria-hidden className="size-3" />
        {name}
      </button>
    );
  };
  const readAloudId = `${channelReadAloudScope(props.environmentId, props.channelId)}${message.id}`;
  const readAloud = useChannelReadAloud(
    readAloudId,
    !display.withdrawn && body.markdown.trim() ? body.markdown : null,
  );
  const copyText = display.withdrawn
    ? undefined
    : channelMessageCopyText(withLegacyTagMentions(display.text, message), quoteAuthorOf, nameOf);
  const actionsRef = useRef<HTMLButtonElement>(null);
  const { copyToClipboard } = useCopyToClipboard<void>({
    onError: (error: Error) => showAnchoredCopyErrorToast(actionsRef, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  const hasActions =
    props.canReact || readAloud !== null || copyText !== undefined || props.onEdit !== undefined;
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
  // The hover bar has its own reaction picker, so its menu leaves the reactions out.
  const openActions = (event: MouseEvent<HTMLButtonElement>, withReactions = true) => {
    const api = readLocalApi();
    if (!api) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const reactions = message.reactions ?? [];
    const items: ContextMenuItem<
      ChannelReactionKind | "pin" | "reply" | "copy" | "read-aloud" | "edit" | "withdraw"
    >[] = [
      ...(props.onReply
        ? [
            {
              id: "reply" as const,
              label: gt({ context: "verb, answers a channel message in its thread" })`Reply`,
              icon: "message-square",
            },
          ]
        : []),
      ...(props.canReact && withReactions ? ChannelReactionKind.literals : []).map((kind) => ({
        id: kind,
        label: gt`${select(
          { kind },
          {
            thumbs_up: "Thumbs up",
            check: "Check mark",
            thumbs_down: "Thumbs down",
            shrug: "Shrug",
            question: "Question mark",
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
      ...(copyText === undefined
        ? []
        : [{ id: "copy" as const, label: gt`Copy message`, icon: "copy", separatorBefore: true }]),
      ...(readAloud
        ? [
            {
              id: "read-aloud" as const,
              label: readAloud.label,
              separatorBefore: copyText === undefined,
            },
          ]
        : []),
      ...(props.onEdit
        ? [
            {
              id: "edit" as const,
              label: gt`Edit message`,
              icon: "pencil",
              separatorBefore: true,
            },
          ]
        : []),
      ...(props.onWithdraw
        ? [
            {
              id: "withdraw" as const,
              label: gt`Withdraw message…`,
              icon: "trash",
              destructive: true,
              separatorBefore: props.onEdit === undefined,
            },
          ]
        : []),
    ];
    void api.contextMenu
      .show(items, { x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event))
      .then((clicked) => {
        if (clicked === null) return;
        if (clicked === "pin") togglePin();
        else if (clicked === "reply") props.onReply?.();
        else if (clicked === "edit") props.onEdit?.();
        else if (clicked === "withdraw") props.onWithdraw?.();
        else if (clicked === "copy") {
          if (copyText !== undefined) copyToClipboard(copyText);
        } else if (clicked === "read-aloud") void readAloud?.toggle();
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
          // Wrapping lets a long row of read markers drop under the text on a narrow screen
          // instead of squeezing it into a column.
          "group/message relative flex flex-wrap gap-x-3 gap-y-1 rounded-lg px-2 py-2",
          props.nested && "ms-5 rounded-s-none border-s-2 border-border/70 ps-3",
          tagsUser && "bg-warning/5",
          props.highlighted && "bg-info/12",
          hasActions && "max-sm:pe-9 pointer-coarse:pe-9",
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
        <div className="min-w-0 flex-1 basis-48">
          {props.answers === undefined ? null : (
            <button
              type="button"
              className="flex max-w-full cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              onClick={props.onOpenAnswers}
            >
              <CornerDownRightIcon aria-hidden className="size-3 shrink-0" />
              <span dir="auto" className="min-w-0 truncate">
                {props.answers === null
                  ? gt`Replied to an earlier message`
                  : gt`Replied to ${{ root: previewOf(props.answers) }}`}
              </span>
            </button>
          )}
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
            {message.via === undefined ? null : (
              <span dir="auto" className="shrink-0 text-xs text-muted-foreground">
                {gt({
                  context:
                    "after the author of a channel message an assistant posted for the user from another app, e.g. 'You · via Claude Code'",
                })`· via ${{ app: message.via }}`}
              </span>
            )}
            {props.pending ? (
              <span className="shrink-0 text-xs text-muted-foreground italic">
                <T context="a channel message waiting for the channel's owner to accept it">
                  Sending…
                </T>
              </span>
            ) : null}
            <SharedTooltipTrigger
              label={formatChatTimestampTooltip(message.createdAt, props.timestampFormat, m)}
              side="top"
              render={
                <time
                  dateTime={message.createdAt}
                  aria-label={formatChatTimestampTooltip(
                    message.createdAt,
                    props.timestampFormat,
                    m,
                  )}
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
            <div
              ref={readAloudHighlightRoot(readAloudId)}
              {...(props.pending
                ? {}
                : {
                    "data-assistant-citation-source": message.id,
                    "data-assistant-citation-environment": props.environmentId,
                    "data-assistant-citation-thread": props.channelId,
                  })}
              onMouseMove={(event) => hoverReadAloudWord(readAloudId, event.nativeEvent)}
              onMouseLeave={() => clearReadAloudHover(readAloudId)}
              onClick={(event) => {
                const reading = jumpReadAloudOnClick(readAloudId, body.markdown, event.nativeEvent);
                if (reading)
                  void reading.then(() =>
                    toastReadAloudError(readAloudId, gt`Could not read aloud`),
                  );
              }}
            >
              <ChatMarkdown
                text={body.markdown}
                cwd={undefined}
                environmentId={props.environmentId}
                lineBreaks
                renderContextReference={renderReference}
              />
            </div>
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
        {hasActions ? (
          <>
            <ChannelReactionPicker
              reactions={message.reactions ?? []}
              onToggle={props.canReact ? react : undefined}
              pinned={props.pinned}
              onTogglePin={canPin ? togglePin : undefined}
              onReply={props.onReply}
              copyText={copyText}
              readAloud={readAloud}
              onMore={
                props.onEdit || props.onWithdraw ? (event) => openActions(event, false) : undefined
              }
            />
            <button
              ref={actionsRef}
              type="button"
              aria-label={gt`Message actions`}
              aria-haspopup="menu"
              className="absolute end-1 top-1 hidden size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring max-sm:flex pointer-coarse:flex"
              onClick={(event) => openActions(event)}
            >
              <EllipsisIcon aria-hidden className="size-4" />
            </button>
          </>
        ) : null}
        <ChannelReaders
          environmentId={props.environmentId}
          readers={props.readers}
          latestSeq={props.latestSeq}
          deliveryHeld={props.deliveryHeld}
          onOpenMember={props.onOpenMember}
        />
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
            ? gt`${{ name }} is working. It gets newer messages when it finishes, or at once if mentioned.`
            : standing === "settled"
              ? gt`${{ name }} is settled. It gets newer messages when someone mentions it.`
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
