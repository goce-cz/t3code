import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  channelMemberKey,
  channelReadMarkers,
  messageTagsUser,
} from "@t3tools/client-runtime/state/channels";
import {
  isUnknownUnionMember,
  type ChannelMember,
  type ChannelMemberRef,
  type ChannelMessage,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { T, useGT, useLocale, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChannelAgentAvatar, ChannelUserAvatar } from "./ChannelAvatar";

export function ChannelMessageList(props: {
  readonly environmentId: EnvironmentId;
  readonly messages: ReadonlyArray<ChannelMessage>;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly timestampFormat: TimestampFormat;
  readonly canLoadOlder: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadOlder: () => void;
  readonly onAtEndChange: (atEnd: boolean) => void;
  readonly onOpenMember: (member: ChannelMemberRef) => void;
}) {
  const { onAtEndChange } = props;
  const membersByKey = new Map(props.members.map((member) => [channelMemberKey(member), member]));
  const markers = channelReadMarkers(props.messages, props.members);
  const attachList = (list: LegendListRef | null) => {
    if (!list) return;
    const state = list.getState();
    onAtEndChange(state.isAtEnd);
    return state.listen("isAtEnd", onAtEndChange);
  };
  if (props.messages.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        <T>No messages yet. Tag a member with @ to ask it something.</T>
      </div>
    );
  }
  return (
    <LegendList<ChannelMessage>
      ref={attachList}
      data={props.messages}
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
          message={item}
          author={
            !isUnknownUnionMember(item.author) && item.author.kind === "agent"
              ? (membersByKey.get(channelMemberKey(item.author)) ?? null)
              : null
          }
          membersByKey={membersByKey}
          readers={markers.get(item.seq) ?? null}
          timestampFormat={props.timestampFormat}
          onOpenMember={props.onOpenMember}
        />
      )}
    />
  );
}

function ChannelMessageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly message: ChannelMessage;
  readonly author: ChannelMember | null;
  readonly membersByKey: ReadonlyMap<string, ChannelMember>;
  readonly readers: ReadonlyArray<ChannelMember> | null;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenMember: (member: ChannelMemberRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { message } = props;
  const author = isUnknownUnionMember(message.author) ? null : message.author;
  const agent =
    author?.kind === "agent"
      ? { environmentId: author.environmentId, threadId: author.threadId }
      : null;
  const authorName =
    author?.kind === "user"
      ? gt({ context: "the user, as the author of a channel message" })`You`
      : (props.author?.title ?? gt`Former member`);
  const tagsUser = messageTagsUser(message);
  const tagLabels = message.tags.flatMap((tag) => {
    if (isUnknownUnionMember(tag)) return [];
    if (tag.kind === "user") {
      return [
        { key: "user", label: gt({ context: "a tag of the user in a channel message" })`@you` },
      ];
    }
    const key = channelMemberKey(tag);
    const title = props.membersByKey.get(key)?.title ?? gt`Former member`;
    return [{ key, label: `@${title}` }];
  });
  const amendment = message.amendment;
  return (
    <div className="chat-content-lane px-4">
      <div
        className={cn(
          "relative flex gap-3 rounded-lg px-2 py-2",
          tagsUser && "bg-warning/8 ring-1 ring-warning/20 ring-inset",
        )}
      >
        {agent ? (
          <button
            type="button"
            className="h-fit cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={gt`Open ${{ name: authorName }}`}
            onClick={() => props.onOpenMember(agent)}
          >
            <ChannelAgentAvatar threadId={agent.threadId} size="message" />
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
                onClick={() => props.onOpenMember(agent)}
              >
                {authorName}
              </button>
            ) : (
              <span dir="auto" className="truncate text-sm font-semibold text-foreground">
                {authorName}
              </span>
            )}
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
            {tagLabels.length > 0 ? (
              <span className="flex min-w-0 flex-wrap items-baseline gap-1">
                {tagLabels.map((tag) => (
                  <span
                    key={tag.key}
                    dir="auto"
                    className="max-w-48 truncate rounded-full bg-muted px-1.5 text-xs text-muted-foreground"
                  >
                    {tag.label}
                  </span>
                ))}
              </span>
            ) : null}
          </div>
          {amendment ? (
            <>
              <div className="text-muted-foreground line-through decoration-muted-foreground/60">
                <ChatMarkdown
                  text={message.text}
                  cwd={undefined}
                  environmentId={props.environmentId}
                  lineBreaks
                />
              </div>
              {amendment.text.length > 0 ? (
                <ChatMarkdown
                  text={amendment.text}
                  cwd={undefined}
                  environmentId={props.environmentId}
                  lineBreaks
                />
              ) : (
                <p className="text-xs text-muted-foreground italic">
                  <T>Withdrawn</T>
                </p>
              )}
            </>
          ) : (
            <ChatMarkdown
              text={message.text}
              cwd={undefined}
              environmentId={props.environmentId}
              lineBreaks
            />
          )}
        </div>
        {props.readers ? (
          <Tooltip>
            <TooltipTrigger render={<div className="absolute end-2 bottom-1 flex -space-x-1.5" />}>
              {props.readers.map((reader) => (
                <ChannelAgentAvatar
                  key={channelMemberKey(reader)}
                  threadId={reader.threadId}
                  size="marker"
                />
              ))}
            </TooltipTrigger>
            <TooltipPopup side="top">
              {gt`Read by ${{
                names: formatConjunctionList(
                  props.readers.map((reader) => reader.title),
                  locale,
                  m,
                ),
              }}`}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}
