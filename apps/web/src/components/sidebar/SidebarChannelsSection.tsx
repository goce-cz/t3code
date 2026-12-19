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
import { BellOffIcon, HashIcon, PlusIcon } from "lucide-react";
import { lazy, Suspense, useState, type MouseEvent } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { isMacPlatform } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  channelCreateEnvironmentIdsAtom,
  type ListedChannel,
  useChannelEnvironmentIds,
  useListedChannels,
} from "../../state/channels";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { textDirection } from "../../textDirection";
import { mainViewPanelRef, openChannel } from "../channels/channelNavigation";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, useSidebarMobile } from "../ui/sidebar";

const ChannelCreateDialog = lazy(() => import("../channels/ChannelCreateDialog"));

function routeChannelKey(matches: ReadonlyArray<{ readonly params: unknown }>) {
  const params = (matches.at(-1)?.params ?? {}) as {
    readonly environmentId?: string;
    readonly channelId?: string;
  };
  return params.environmentId && params.channelId
    ? channelKey({ ownerEnvironmentId: params.environmentId, channelId: params.channelId })
    : null;
}

/**
 * Channels above the thread list; absent where no environment serves them. While the sidebar
 * searches, only the channels that match, above the thread results.
 */
export function SidebarChannelsSection(props: { readonly searchQuery?: string }) {
  const environmentIds = useChannelEnvironmentIds();
  if (environmentIds.length === 0) return null;
  return <ChannelsSection searchQuery={props.searchQuery?.trim() ?? ""} />;
}

function ChannelsSection(props: { readonly searchQuery: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const listed = sidebarChannels(useListedChannels());
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  // As thread rows and search do: name the machine only when more than one is known.
  const environmentLabelOf = (channel: ListedChannel) =>
    identities.length > 1
      ? (identities.find((identity) => identity.environmentId === channel.environmentId)?.label ??
        null)
      : null;
  const searching = props.searchQuery !== "";
  const channels = searching
    ? searchSidebarChannels(listed, props.searchQuery, environmentLabelOf)
    : listed;
  const sharedNames = new Set(
    listed
      .filter(
        (channel, index) => listed.findIndex((other) => other.name === channel.name) !== index,
      )
      .map((channel) => channel.name),
  );
  const canCreate = useAtomValue(channelCreateEnvironmentIdsAtom).length > 0;
  const activeKey = useMatches({ select: routeChannelKey });
  const [expanded, setExpanded] = useLocalStorage(
    "t3code:sidebar-channels-expanded",
    true,
    Schema.Boolean,
  );
  const [creating, setCreating] = useState(false);
  // Rows show their own marks, so only a collapsed list sums them onto its heading.
  const attention = expanded ? null : channelListAttention(channels);
  const open = (channel: ListedChannel, place: "main" | "panel" = "main") => {
    if (isMobile) setOpenMobile(false);
    openChannel({
      navigate,
      channel,
      panelRef: place === "panel" ? mainViewPanelRef(router.state.matches.at(-1)?.params) : null,
      intent: place,
    });
  };
  const openFromClick = (event: MouseEvent, channel: ListedChannel) => {
    const modifier = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
    open(channel, modifier ? "panel" : "main");
  };
  const showMenu = (event: MouseEvent, channel: ListedChannel) => {
    const api = readLocalApi();
    if (!api || mainViewPanelRef(router.state.matches.at(-1)?.params) === null) return;
    event.preventDefault();
    void api.contextMenu
      .show(
        [{ id: "panel", label: gt`Open in side panel` }] as const,
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      )
      .then(
        (clicked) => {
          if (clicked === "panel") open(channel, "panel");
        },
        () => undefined,
      );
  };
  if (searching && channels.length === 0) return null;
  const showRows = searching || expanded;
  return (
    <div className="mb-2 flex flex-col">
      <ul ref={attachSidebarTree} role="presentation" className="flex flex-col gap-px">
        {searching ? null : (
          <li className="mx-0.5 list-none">
            <CollapsibleSectionHeader
              data-sidebar-row="shelf:channels"
              expanded={expanded}
              onClick={() => setExpanded(!expanded)}
              accessory={
                attention && attention.mentions > 0 ? (
                  <MentionBadge count={attention.mentions} />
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
          </li>
        )}
        {showRows
          ? channels.map((channel) => {
              const key = channelKey(channel);
              const unread = channelShowsUnread(channel);
              const count = channel.unreadTagCount;
              const environmentLabel = environmentLabelOf(channel);
              const machine = machines.get(channel.environmentId) ?? "server";
              return (
                <li key={key} className="list-none">
                  <SidebarMenuButton
                    size="row"
                    data-sidebar-row={`channel:${key}`}
                    isActive={activeKey === key}
                    aria-current={activeKey === key ? "page" : undefined}
                    onClick={(event) => openFromClick(event, channel)}
                    onMouseDown={(event) => {
                      if (event.button === 1) event.preventDefault();
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      open(channel, "panel");
                    }}
                    onContextMenu={(event) => showMenu(event, channel)}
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
                    {environmentLabel === null ? null : sharedNames.has(channel.name) ? (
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
            })
          : null}
        {expanded && canCreate && !searching ? (
          <li className="list-none">
            <SidebarMenuButton
              size="row"
              data-sidebar-row="channel:new"
              onClick={() => setCreating(true)}
            >
              <PlusIcon aria-hidden />
              <span>
                <T>New channel</T>
              </span>
            </SidebarMenuButton>
          </li>
        ) : null}
      </ul>
      {creating ? (
        <Suspense fallback={null}>
          <ChannelCreateDialog
            onClose={() => setCreating(false)}
            onCreated={(channel) => {
              setCreating(false);
              open(channel);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function MentionBadge({ count }: { count: number }) {
  const gt = useGT();
  return (
    <span
      aria-label={gt`${plural({ count }, { one: part`${{ count }} unread mention`, other: part`${{ count }} unread mentions` })}`}
      className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-3xs font-semibold text-primary-foreground tabular-nums"
    >
      {count}
    </span>
  );
}
