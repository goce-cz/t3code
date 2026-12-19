import { useAtomValue } from "@effect/atom-react";
import { sidebarChannels } from "@t3tools/client-runtime/state/channels";
import { useMatches, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArchiveIcon,
  BellIcon,
  BellOffIcon,
  HashIcon,
  type LucideIcon,
  MailOpenIcon,
  PinIcon,
  PinOffIcon,
  Trash2Icon,
  UserPlusIcon,
} from "lucide-react";

import {
  channelCreateEnvironmentIdsAtom,
  channelRouteParams,
  useListedChannels,
} from "../state/channels";
import { type ChannelMenuId, useChannelActions } from "./channels/channelActions";
import { openChannelCreateDialog } from "./channels/ChannelCreateDialogHost";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";

const ICONS: Record<string, LucideIcon> = {
  archive: ArchiveIcon,
  bell: BellIcon,
  "bell-off": BellOffIcon,
  "mail-open": MailOpenIcon,
  pin: PinIcon,
  "pin-off": PinOffIcon,
  trash: Trash2Icon,
  "user-plus": UserPlusIcon,
};

// The open channel's menu actions that the open thread's palette rows also offer, and members.
const PALETTE_ACTIONS: ReadonlySet<ChannelMenuId> = new Set([
  "members",
  "pin",
  "unpin",
  "mark-unread",
  "mute",
  "unmute",
  "archive",
  "unarchive",
  "delete",
]);

function routeChannel(matches: ReadonlyArray<{ readonly params: unknown }>) {
  const params = (matches.at(-1)?.params ?? {}) as {
    readonly environmentId?: string;
    readonly channelId?: string;
  };
  return params.environmentId && params.channelId
    ? `${params.environmentId}:${params.channelId}`
    : null;
}

/**
 * Channels for the palette: each listed channel to open by name, "New channel", and the open
 * channel's actions. Channels are not part of the next and previous thread cycle.
 */
export function useCommandPaletteChannelItems() {
  const gt = useGT();
  const navigate = useNavigate();
  const listed = useListedChannels();
  const canCreate = useAtomValue(channelCreateEnvironmentIdsAtom).length > 0;
  const openKey = useMatches({ select: routeChannel });
  const actions = useChannelActions();

  const channelItems: CommandPaletteActionItem[] = sidebarChannels(listed).map((channel) => ({
    kind: "action",
    value: `channel:${channel.environmentId}:${channel.channelId}`,
    searchTerms: [channel.name, ...(channel.description ? [channel.description] : [])],
    title: `#${channel.name}`,
    ...(channel.description ? { description: channel.description } : {}),
    icon: <HashIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        to: "/channels/$environmentId/$channelId",
        params: channelRouteParams(channel),
      });
    },
  }));

  const newChannelItem: CommandPaletteActionItem | null = canCreate
    ? {
        kind: "action",
        value: "action:new-channel",
        searchTerms: ["new channel", "create channel", "channel"],
        title: gt`New channel`,
        icon: <HashIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "channel.new",
        run: async () => openChannelCreateDialog(),
      }
    : null;

  const openChannel =
    openKey === null
      ? undefined
      : listed.find((channel) => `${channel.environmentId}:${channel.channelId}` === openKey);
  const openChannelActionItems: CommandPaletteActionItem[] =
    openChannel === undefined
      ? []
      : actions.menuItems(openChannel).flatMap((item) => {
          if (!PALETTE_ACTIONS.has(item.id)) return [];
          const Icon = item.icon ? ICONS[item.icon] : undefined;
          return [
            {
              kind: "action" as const,
              value: `channel-action:${item.id}`,
              searchTerms: ["channel"],
              title: item.id === "members" ? gt`Channel members…` : item.label,
              icon: Icon ? <Icon className={ITEM_ICON_CLASS} /> : null,
              ...(item.detail ? { description: item.detail } : {}),
              ...(item.disabled ? { disabled: true } : {}),
              run: () => actions.run(openChannel, item.id),
            },
          ];
        });

  return { channelItems, newChannelItem, openChannelActionItems };
}
