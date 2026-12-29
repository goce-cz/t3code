import { RegistryContext } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ChannelShell } from "@t3tools/contracts/channel";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import { useContext } from "react";

import { configuredHostedAppUrl } from "../../hostedPairing";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { getClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import {
  type ChannelDialog,
  channelDialogRequestAtom,
  channelEnvironment,
  channelRouteParams,
  type ListedChannel,
} from "../../state/channels";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { clearChannelDraft } from "./channelDraftStore";

export type ChannelMenuId =
  | "panel"
  | "pin"
  | "unpin"
  | "mark-unread"
  | "mute"
  | "unmute"
  | "rename"
  | "description"
  | "members"
  | "info"
  | "copy-link"
  | "archive"
  | "unarchive"
  | "delete";

/** A channel's menu, in the header and on its sidebar row, ordered like a thread's. */
function buildChannelMenuItems(
  state: {
    readonly channel: Pick<
      ChannelShell,
      "pinned" | "muted" | "archived" | "unreadCount" | "latestMessageAt"
    >;
    readonly canOperate: boolean;
    readonly canOpenInPanel?: boolean;
  },
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ChannelMenuId>> {
  const { channel, canOperate } = state;
  const locked = !canOperate;
  return [
    ...(state.canOpenInPanel
      ? [{ id: "panel" as const, label: resolve(msg("Open in side panel")) }]
      : []),
    channel.pinned
      ? {
          id: "unpin" as const,
          label: resolve(msg("Unpin channel")),
          icon: "pin-off",
          disabled: locked,
        }
      : { id: "pin" as const, label: resolve(msg("Pin channel")), icon: "pin", disabled: locked },
    ...(!channel.archived && channel.unreadCount === 0 && channel.latestMessageAt !== null
      ? [
          {
            id: "mark-unread" as const,
            label: resolve(msg("Mark unread")),
            icon: "mail-open",
            disabled: locked,
          },
        ]
      : []),
    channel.muted
      ? {
          id: "unmute" as const,
          label: resolve(msg("Unmute channel")),
          icon: "bell",
          disabled: locked,
        }
      : {
          id: "mute" as const,
          label: resolve(msg("Mute channel")),
          detail: resolve(msg("Mentions still notify")),
          icon: "bell-off",
          disabled: locked,
        },
    {
      id: "rename",
      label: resolve(msg("Rename channel")),
      icon: "pencil",
      separatorBefore: true,
      disabled: locked,
    },
    {
      id: "description",
      label: resolve(msg("Edit description")),
      icon: "text-align-start",
      disabled: locked,
    },
    { id: "members", label: resolve(msg("Members…")), icon: "user-plus" },
    { id: "info", label: resolve(msg("Channel info")), icon: "settings" },
    { id: "copy-link", label: resolve(msg("Copy link")), icon: "hash", separatorBefore: true },
    channel.archived
      ? {
          id: "unarchive" as const,
          label: resolve(msg("Unarchive channel")),
          icon: "archive",
          separatorBefore: true,
          disabled: locked,
        }
      : {
          id: "archive" as const,
          label: resolve(msg("Archive channel")),
          icon: "archive",
          separatorBefore: true,
          disabled: locked,
        },
    {
      id: "delete",
      label: resolve(msg("Delete channel")),
      icon: "trash",
      destructive: true,
      disabled: locked,
    },
  ];
}

/** A link that opens the channel, shaped like a thread's copied link. */
function hostedChannelLink(channel: Pick<ListedChannel, "environmentId" | "channelId">) {
  const path = `/channels/${encodeURIComponent(channel.environmentId)}/${encodeURIComponent(channel.channelId)}`;
  // The default hosted app is upstream's build, without channels, so the link goes there only
  // when a hosted app is configured; otherwise to the server this client was loaded from.
  const base = import.meta.env.VITE_HOSTED_APP_URL?.trim()
    ? configuredHostedAppUrl()
    : window.location.origin;
  return new URL(path, base).toString();
}

export interface ChannelActionHandlers {
  /** Where the action was chosen next to the channel's own dialogs; otherwise its page opens them. */
  readonly openDialog?: (dialog: ChannelDialog) => void;
  readonly openInPanel?: () => void;
  /** Instead of leaving the channel's page when it is the one on screen. */
  readonly onDeleted?: () => void;
}

/**
 * The channel actions every surface shares: the header and row menus and the command palette.
 * The server stays authoritative; a refused action toasts its reason.
 */
export function useChannelActions() {
  const m = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const registry = useContext(RegistryContext);
  const setMuted = useAtomCommand(channelEnvironment.setMuted, { reportFailure: false });
  const setPinned = useAtomCommand(channelEnvironment.setPinned, { reportFailure: false });
  const setArchived = useAtomCommand(channelEnvironment.setArchived, { reportFailure: false });
  const markUnread = useAtomCommand(channelEnvironment.markUnread, { reportFailure: false });
  const remove = useAtomCommand(channelEnvironment.delete, { reportFailure: false });

  const canOperate = (channel: ListedChannel) =>
    registry.get(channelEnvironment.post.permissionAtom(channel.environmentId));

  const isOnScreen = (channel: ListedChannel) => {
    const params = (router.state.matches.at(-1)?.params ?? {}) as Partial<
      Record<"environmentId" | "channelId", string>
    >;
    return params.environmentId === channel.environmentId && params.channelId === channel.channelId;
  };

  const failureToast = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };

  const openDialogOnPage = (channel: ListedChannel, dialog: ChannelDialog) => {
    registry.set(channelDialogRequestAtom, {
      environmentId: channel.environmentId,
      channelId: channel.channelId,
      dialog,
    });
    if (!isOnScreen(channel)) {
      void navigate({
        to: "/channels/$environmentId/$channelId",
        params: channelRouteParams(channel),
      });
    }
  };

  const run = async (
    channel: ListedChannel,
    action: ChannelMenuId,
    handlers: ChannelActionHandlers = {},
  ) => {
    const ref = { ownerEnvironmentId: channel.environmentId, channelId: channel.channelId };
    const environmentId = channel.environmentId;
    switch (action) {
      case "panel":
        handlers.openInPanel?.();
        return;
      case "members":
      case "rename":
      case "description":
      case "info":
        if (handlers.openDialog) handlers.openDialog(action);
        else openDialogOnPage(channel, action);
        return;
      case "pin":
      case "unpin": {
        const result = await setPinned({
          environmentId,
          input: { channel: ref, pinned: action === "pin" },
        });
        failureToast(
          action === "pin"
            ? m(msg("Could not pin the channel"))
            : m(msg("Could not unpin the channel")),
          result,
        );
        return;
      }
      case "mark-unread":
        failureToast(
          m(msg("Could not mark the channel unread")),
          await markUnread({ environmentId, input: { channel: ref } }),
        );
        return;
      case "mute":
      case "unmute":
        failureToast(
          m(msg("Could not change notifications")),
          await setMuted({ environmentId, input: { channel: ref, muted: action === "mute" } }),
        );
        return;
      case "copy-link": {
        const copied = await settlePromise(() =>
          writeTextToClipboard(hostedChannelLink(channel), {
            target: "channel link",
            unavailableMessage: msg("Clipboard API is unavailable while copying the channel link."),
            failureMessage: msg("Failed to copy the channel link to the clipboard."),
          }),
        );
        if (copied._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: m(msg("Failed to copy channel link")),
            description: thrownErrorMessage(squashAtomCommandFailure(copied), m) ?? undefined,
          });
        }
        return;
      }
      case "archive":
      case "unarchive": {
        const api = readLocalApi();
        if (action === "archive" && getClientSettings().confirmThreadArchive && api) {
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(m(msg`Archive channel "${{ name: channel.name }}"?`)),
          );
          if (confirmed._tag === "Failure" || !confirmed.value) return;
        }
        const result = await setArchived({
          environmentId,
          input: { channel: ref, archived: action === "archive" },
        });
        failureToast(
          action === "archive"
            ? m(msg("Could not archive the channel"))
            : m(msg("Could not unarchive the channel")),
          result,
        );
        return;
      }
      case "delete": {
        // It deletes the messages for everyone, so it always asks, whatever the thread setting says.
        const api = readLocalApi();
        if (!api) return;
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              m(msg`Delete channel "${{ name: channel.name }}"?`),
              m(msg("This permanently deletes its messages for everyone in it.")),
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
        const result = await remove({ environmentId, input: { channel: ref } });
        if (result._tag === "Failure") {
          failureToast(m(msg("Could not delete the channel")), result);
          return;
        }
        clearChannelDraft(channel.environmentId, channel.channelId);
        if (handlers.onDeleted) handlers.onDeleted();
        else if (isOnScreen(channel)) void navigate({ to: "/" });
        return;
      }
    }
  };

  const menuItems = (channel: ListedChannel, options?: { readonly canOpenInPanel?: boolean }) =>
    buildChannelMenuItems(
      {
        channel,
        canOperate: canOperate(channel),
        ...(options?.canOpenInPanel ? { canOpenInPanel: true } : {}),
      },
      m,
    );

  return { run, menuItems };
}
