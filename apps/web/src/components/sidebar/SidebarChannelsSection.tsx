import { useAtomValue } from "@effect/atom-react";
import {
  channelKey,
  channelListAttention,
  channelShowsUnread,
  searchSidebarChannels,
  sidebarChannels,
} from "@t3tools/client-runtime/state/channels";
import { useMatches, useNavigate, useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT } from "gt-react";
import { BellOffIcon, HashIcon, PinIcon, PlusIcon } from "lucide-react";
import type { MouseEvent } from "react";
import { useStore } from "zustand";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { cn, isMacPlatform } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  channelCreateEnvironmentIdsAtom,
  type ListedChannel,
  useChannelEnvironmentIds,
  useListedChannels,
} from "../../state/channels";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { textDirection } from "../../textDirection";
import { useChannelActions } from "../channels/channelActions";
import { openChannelCreateDialog } from "../channels/ChannelCreateDialogHost";
import { mainViewPanelRef, openChannel } from "../channels/channelNavigation";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, useSidebarMobile } from "../ui/sidebar";
import {
  activeSearchResultIndex,
  type SearchHighlight,
  searchResultElementId,
} from "./SidebarSearchResults";

const EMPTY_CHANNELS: ReadonlyArray<ListedChannel> = [];

function routeChannelKey(matches: ReadonlyArray<{ readonly params: unknown }>) {
  const params = (matches.at(-1)?.params ?? {}) as {
    readonly environmentId?: string;
    readonly channelId?: string;
  };
  return params.environmentId && params.channelId
    ? channelKey({ ownerEnvironmentId: params.environmentId, channelId: params.channelId })
    : null;
}

/** As thread rows and search do: name the machine only when more than one is known. */
function useChannelEnvironmentLabel() {
  const identities = useEnvironmentIdentities();
  return (channel: ListedChannel) =>
    identities.length > 1
      ? (identities.find((identity) => identity.environmentId === channel.environmentId)?.label ??
        null)
      : null;
}

/** The sidebar's channels that match its search, best first; the sidebar lists them above threads. */
export function useSidebarChannelSearch(query: string) {
  const listed = sidebarChannels(useListedChannels());
  const environmentLabelOf = useChannelEnvironmentLabel();
  const trimmed = query.trim();
  return trimmed === ""
    ? EMPTY_CHANNELS
    : searchSidebarChannels(listed, trimmed, environmentLabelOf);
}

/** Opens a channel from the sidebar: on its page, or beside what the main view shows. */
export function useOpenSidebarChannel() {
  const navigate = useNavigate();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (channel: ListedChannel, place: "main" | "panel" = "main") => {
    if (isMobile) setOpenMobile(false);
    openChannel({
      navigate,
      channel,
      panelRef: place === "panel" ? mainViewPanelRef(router.state.matches.at(-1)?.params) : null,
      intent: place,
    });
  };
}

export interface SidebarChannelSearch {
  readonly results: ReadonlyArray<ListedChannel>;
  /** Every result's key, channels first, so one combobox walks both lists. */
  readonly resultKeys: ReadonlyArray<string>;
  readonly highlight: SearchHighlight;
  readonly lostHighlightKey: string | null;
  readonly onHighlight: (index: number) => void;
}

/**
 * Channels above the thread list; absent where no environment serves them. While the sidebar
 * searches, only the channels that match, above the thread results.
 */
export function SidebarChannelsSection(props: { readonly search?: SidebarChannelSearch }) {
  const environmentIds = useChannelEnvironmentIds();
  if (environmentIds.length === 0) return null;
  if (props.search) {
    return props.search.results.length === 0 ? null : <ChannelSearchResults {...props.search} />;
  }
  return <ChannelsSection />;
}

function ChannelSearchResults(props: SidebarChannelSearch) {
  const gt = useGT();
  const listed = sidebarChannels(useListedChannels());
  const highlight = useStore(props.highlight);
  const activeIndex = activeSearchResultIndex(props.resultKeys, highlight.key, false);
  const scrollIntoView = highlight.scrollIntoView || highlight.key === props.lostHighlightKey;
  return (
    <ul
      role="listbox"
      aria-label={gt`Channel search results`}
      className="mb-2 flex flex-col gap-px"
    >
      {props.results.map((channel, index) => (
        <ChannelRow
          key={channelKey(channel)}
          channel={channel}
          listed={listed}
          search={{
            id: searchResultElementId(index),
            highlighted: activeIndex === index,
            scrollIntoView: scrollIntoView && activeIndex === index,
            onHighlight: () => props.onHighlight(index),
          }}
        />
      ))}
    </ul>
  );
}

function ChannelsSection() {
  const gt = useGT();
  const channels = sidebarChannels(useListedChannels());
  const open = useOpenSidebarChannel();
  const canCreate = useAtomValue(channelCreateEnvironmentIdsAtom).length > 0;
  const [expanded, setExpanded] = useLocalStorage(
    "t3code:sidebar-channels-expanded",
    true,
    Schema.Boolean,
  );
  // Rows show their own marks, so only a collapsed list sums them onto its heading.
  const attention = expanded ? null : channelListAttention(channels);
  return (
    <div className="mb-2 flex flex-col">
      <ul ref={attachSidebarTree} role="presentation" className="flex flex-col gap-px">
        <li className="group/channels-header relative mx-0.5 list-none">
          <CollapsibleSectionHeader
            data-sidebar-row="shelf:channels"
            expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            accessory={
              attention && attention.mentions > 0 ? (
                <MentionBadge count={attention.mentions} hideOnHeaderHover={canCreate} />
              ) : undefined
            }
          >
            {attention && (attention.unread || attention.mentions > 0) ? (
              <span className="font-semibold text-sidebar-foreground">
                {gt({ context: "sidebar section" })`Channels`}
                {attention.mentions === 0 ? (
                  <span className="sr-only">
                    {" "}
                    {gt({ context: "a collapsed sidebar section has unread messages" })`Unread`}
                  </span>
                ) : null}
              </span>
            ) : (
              gt({ context: "sidebar section" })`Channels`
            )}
          </CollapsibleSectionHeader>
          {canCreate ? (
            // Left of the chevron, over the badge that hides while it shows.
            <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/channels-header:opacity-100 pointer-coarse:opacity-100">
              <SharedTooltipTrigger
                render={
                  <Button
                    data-sidebar-action-for="shelf:channels"
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`New channel`}
                    onClick={() =>
                      openChannelCreateDialog({ onCreated: (channel) => open(channel) })
                    }
                  />
                }
                label={
                  <>
                    <T>New channel</T>
                  </>
                }
              >
                <PlusIcon aria-hidden />
              </SharedTooltipTrigger>
            </span>
          ) : null}
        </li>
        {expanded
          ? channels.map((channel) => (
              <ChannelRow key={channelKey(channel)} channel={channel} listed={channels} />
            ))
          : null}
        {expanded && channels.length === 0 ? (
          <li className="list-none px-2 py-1.5 text-xs text-sidebar-muted-foreground">
            <T>No channels yet</T>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

const scrollIntoViewOnMount = (node: HTMLLIElement | null) => {
  node?.scrollIntoView({ block: "nearest" });
};

function ChannelRow(props: {
  readonly channel: ListedChannel;
  /** The sidebar's channels, to tell those that share a name apart by machine. */
  readonly listed: ReadonlyArray<ListedChannel>;
  readonly search?: {
    readonly id: string;
    readonly highlighted: boolean;
    readonly scrollIntoView: boolean;
    readonly onHighlight: () => void;
  };
}) {
  const { channel, search } = props;
  const gt = useGT();
  const router = useRouter();
  const open = useOpenSidebarChannel();
  const actions = useChannelActions();
  const machines = useEnvironmentMachines();
  const environmentLabel = useChannelEnvironmentLabel()(channel);
  const activeKey = useMatches({ select: routeChannelKey });
  const key = channelKey(channel);
  const unread = channelShowsUnread(channel);
  const count = channel.unreadTagCount;
  const machine = machines.get(channel.environmentId) ?? "server";
  const sharesName = props.listed.some(
    (other) => other.name === channel.name && channelKey(other) !== key,
  );

  const openFromClick = (event: MouseEvent) => {
    const modifier = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    open(channel, modifier ? "panel" : "main");
  };
  const showMenu = (event: MouseEvent) => {
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    const canOpenInPanel =
      activeKey !== key && mainViewPanelRef(router.state.matches.at(-1)?.params) !== null;
    // The row menu is text only, like a thread row's.
    const items = actions
      .menuItems(channel, { canOpenInPanel })
      .map(({ icon: _icon, ...item }) => item);
    void api.contextMenu
      .show(items, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event))
      .then(
        (clicked) => {
          if (clicked !== null) {
            void actions.run(channel, clicked, { openInPanel: () => open(channel, "panel") });
          }
        },
        () => undefined,
      );
  };

  return (
    <li
      ref={search?.scrollIntoView ? scrollIntoViewOnMount : undefined}
      role={search ? "presentation" : undefined}
      className="list-none"
    >
      <SidebarMenuButton
        size="row"
        data-sidebar-row={search ? undefined : `channel:${key}`}
        {...(search
          ? {
              id: search.id,
              role: "option",
              tabIndex: -1,
              "aria-selected": search.highlighted,
              onMouseMove: search.onHighlight,
              // Focus stays in the search box, as it does for thread results.
              onPointerDown: (event: MouseEvent) => event.preventDefault(),
            }
          : {})}
        isActive={search?.highlighted || activeKey === key}
        aria-current={activeKey === key ? "page" : undefined}
        onClick={openFromClick}
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault();
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          open(channel, "panel");
        }}
        onContextMenu={showMenu}
      >
        <HashIcon aria-hidden />
        <span
          dir={textDirection(channel.name)}
          className={
            unread || count > 0
              ? "min-w-0 flex-1 truncate font-semibold text-sidebar-foreground"
              : "min-w-0 flex-1 truncate"
          }
        >
          {channel.name}
        </span>
        {environmentLabel === null ? null : sharesName ? (
          <span className="flex max-w-[45%] min-w-0 shrink-0 items-center gap-1.5 text-xs font-normal text-secondary-label">
            <EnvironmentMachineIcon
              aria-hidden
              kind={machine}
              className="size-3.5 shrink-0 text-icon-muted"
            />
            <span className="min-w-0 truncate" dir={textDirection(environmentLabel)}>
              {environmentLabel}
            </span>
          </span>
        ) : (
          <SharedTooltipTrigger
            render={
              <span
                role="img"
                aria-label={environmentLabel}
                className="inline-flex shrink-0 items-center"
              />
            }
            side="top"
            label={environmentLabel}
          >
            <EnvironmentMachineIcon
              aria-hidden
              kind={machine}
              className="size-3.5 shrink-0 text-icon-muted"
            />
          </SharedTooltipTrigger>
        )}
        {channel.pinned ? (
          <PinIcon
            aria-label={gt`Pinned`}
            role="img"
            className="size-3 shrink-0 text-muted-foreground/65"
          />
        ) : null}
        {channel.muted ? (
          <BellOffIcon
            aria-label={gt`Muted`}
            className="size-3 shrink-0 text-sidebar-muted-foreground"
          />
        ) : null}
        {count > 0 ? <MentionBadge count={count} /> : null}
      </SidebarMenuButton>
    </li>
  );
}

function MentionBadge({
  count,
  hideOnHeaderHover = false,
}: {
  count: number;
  hideOnHeaderHover?: boolean;
}) {
  const gt = useGT();
  return (
    <span
      aria-label={gt`${plural({ count }, { one: part`${{ count }} unread mention`, other: part`${{ count }} unread mentions` })}`}
      className={cn(
        "flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-3xs font-semibold text-primary-foreground tabular-nums",
        hideOnHeaderHover &&
          "group-hover/channels-header:invisible group-has-[[data-sidebar-action-for]:focus]/channels-header:invisible pointer-coarse:invisible",
      )}
    >
      {count}
    </span>
  );
}
