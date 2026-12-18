import { useAtomValue } from "@effect/atom-react";
import {
  channelKey,
  channelShowsUnread,
  sidebarChannels,
} from "@t3tools/client-runtime/state/channels";
import { useMatches, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT } from "gt-react";
import { BellOffIcon, HashIcon, PlusIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { attachSidebarTree } from "../../lib/sidebarTree";
import {
  channelCreateEnvironmentIdsAtom,
  type ListedChannel,
  useChannelEnvironmentIds,
  useListedChannels,
} from "../../state/channels";
import { textDirection } from "../../textDirection";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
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

/** Channels above the thread list; absent where no environment serves them. */
export function SidebarChannelsSection() {
  const environmentIds = useChannelEnvironmentIds();
  if (environmentIds.length === 0) return null;
  return <ChannelsSection />;
}

function ChannelsSection() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const channels = sidebarChannels(useListedChannels());
  const canCreate = useAtomValue(channelCreateEnvironmentIdsAtom).length > 0;
  const activeKey = useMatches({ select: routeChannelKey });
  const [expanded, setExpanded] = useLocalStorage(
    "t3code:sidebar-channels-expanded",
    true,
    Schema.Boolean,
  );
  const [creating, setCreating] = useState(false);
  const open = (channel: ListedChannel) => {
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/channels/$environmentId/$channelId",
      params: { environmentId: channel.environmentId, channelId: channel.channelId },
    });
  };
  return (
    <div className="mb-2 flex flex-col">
      <ul ref={attachSidebarTree} role="presentation" className="flex flex-col gap-px">
        <li className="mx-0.5 list-none">
          <CollapsibleSectionHeader
            data-sidebar-row="shelf:channels"
            expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {gt({ context: "sidebar section" })`Channels`}
          </CollapsibleSectionHeader>
        </li>
        {expanded
          ? channels.map((channel) => {
              const key = channelKey(channel);
              const unread = channelShowsUnread(channel);
              const count = channel.unreadTagCount;
              return (
                <li key={key} className="list-none">
                  <SidebarMenuButton
                    size="sm"
                    data-sidebar-row={`channel:${key}`}
                    isActive={activeKey === key}
                    aria-current={activeKey === key ? "page" : undefined}
                    onClick={() => open(channel)}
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
                    {channel.muted ? (
                      <BellOffIcon
                        aria-label={gt`Muted`}
                        className="size-3 shrink-0 text-sidebar-muted-foreground"
                      />
                    ) : null}
                    {count > 0 ? (
                      <span
                        aria-label={gt`${plural({ count }, { one: part`${{ count }} unread mention`, other: part`${{ count }} unread mentions` })}`}
                        className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-3xs font-semibold text-primary-foreground tabular-nums"
                      >
                        {count}
                      </span>
                    ) : null}
                  </SidebarMenuButton>
                </li>
              );
            })
          : null}
        {expanded && canCreate ? (
          <li className="list-none">
            <SidebarMenuButton
              size="sm"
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
