import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { planChannelMarkRead } from "@t3tools/client-runtime/state/channels";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type {
  ChannelId,
  ChannelMemberRef,
  ChannelMessage,
  ChannelMessageId,
  ChannelReactionKind,
  ContextMenuItem,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState, type MouseEvent } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import {
  channelEnvironment,
  channelExpandedThreadsAtom,
  useListedChannel,
} from "../../state/channels";
import { environmentSummaries } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { readAloudController } from "../../speech/readAloud";
import { ExpandedImageDialogHost } from "../chat/ExpandedImageDialog";
import { ReadAloudBar } from "../chat/ReadAloudBar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChannelComposer, type ChannelComposerHandle, ChannelHoldBanner } from "./ChannelComposer";
import { ChannelInfoDialog, ChannelMembersDialog, ChannelTextDialog } from "./ChannelDialogs";
import { clearChannelDraft, readChannelDraft, updateChannelDraft } from "./channelDraftStore";
import { channelImagePreviewKey } from "./ChannelMessageAttachments";
import { ChannelMessageList, type ChannelMessageReveal } from "./ChannelMessageList";
import { ChannelPinnedBar } from "./ChannelPinnedBar";
import { openChannelMemberThread } from "./channelNavigation";
import { channelReadAloudScope, useChannelReading } from "./channelReadAloud";
import { ChannelPanelToggle, useChannelPanel } from "./ChannelPanelToggle";

type ChannelMenuId =
  | "members"
  | "mute"
  | "unmute"
  | "rename"
  | "description"
  | "info"
  | "archive"
  | "unarchive"
  | "delete";

type ChannelDialog = "members" | "rename" | "description" | "info";

function ChannelNotice(props: { readonly children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
      {props.children}
    </div>
  );
}

type ChannelPlacement =
  | { readonly kind: "page"; readonly panelRef: ScopedThreadRef }
  | { readonly kind: "panel"; readonly onClose: () => void };

/**
 * One channel: header, messages and composer, on its own page or as a tab of a right panel.
 * An agent opens in `memberPanelRef`'s panel, the one beside the page or the panel's own host.
 */
export function ChannelConversation({
  environmentId,
  channelId,
  memberPanelRef,
  placement,
}: {
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
  readonly memberPanelRef: ScopedThreadRef;
  readonly placement: ChannelPlacement;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const listed = useListedChannel(environmentId, channelId);
  const view = useAtomValue(channelEnvironment.view(environmentId, channelId));
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const confirmArchive = useClientSettings((settings) => settings.confirmThreadArchive);
  const canOperate = useAtomValue(channelEnvironment.post.permissionAtom(environmentId));
  const markRead = useAtomCommand(channelEnvironment.markRead, { reportFailure: false });
  const history = useAtomCommand(channelEnvironment.history, { reportFailure: false });
  const releaseHold = useAtomCommand(channelEnvironment.releaseHold, { reportFailure: false });
  const setMuted = useAtomCommand(channelEnvironment.setMuted, { reportFailure: false });
  const setArchived = useAtomCommand(channelEnvironment.setArchived, { reportFailure: false });
  const update = useAtomCommand(channelEnvironment.update, { reportFailure: false });
  const remove = useAtomCommand(channelEnvironment.delete, { reportFailure: false });
  const react = useAtomCommand(channelEnvironment.react, { reportFailure: false });
  const pinMessage = useAtomCommand(channelEnvironment.pinMessage, { reportFailure: false });
  const [reveal, setReveal] = useState<ChannelMessageReveal | null>(null);
  const expandedAtom = channelExpandedThreadsAtom(environmentId, channelId);
  const expanded = useAtomValue(expandedAtom);
  // Keyed by channel: the same conversation can be handed another channel. Another channel's
  // reply target comes from its saved draft.
  const [reply, setReply] = useState<{
    readonly channelKey: string;
    readonly message: ChannelMessage | null;
  } | null>(null);
  const channelKey = `${environmentId}:${channelId}`;
  const replyingTo =
    reply?.channelKey === channelKey
      ? reply.message
      : (readChannelDraft(environmentId, channelId)?.replyTo ?? null);
  const setReplyingTo = (message: ChannelMessage | null) => {
    setReply({ channelKey, message });
    updateChannelDraft(environmentId, channelId, { replyTo: message });
  };
  const revealNonce = useRef(0);
  const composerRef = useRef<ChannelComposerHandle>(null);
  const [dialog, setDialog] = useState<ChannelDialog | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  const [releasing, setReleasing] = useState(false);
  const sent = useRef({ seq: 0, at: 0 });
  const readAloudScope = channelReadAloudScope(environmentId, channelId);
  const reading = useChannelReading(readAloudScope);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Speech follows the displayed channel rather than the lifetime of virtualized message rows.
  useEffect(
    () => () => {
      if (readAloudController.getSnapshot().id?.startsWith(readAloudScope))
        readAloudController.stop();
    },
    [readAloudScope],
  );

  const channel = listed.channel;
  const state = view.state;
  const ref = { ownerEnvironmentId: environmentId, channelId };
  const latestSeq = view.messages.at(-1)?.seq ?? 0;
  const userLastReadSeq = state?.userLastReadSeq ?? 0;
  const ready = state !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server, throttled, that the user has seen the latest message while it is on screen
  useEffect(() => {
    if (!atEnd || !canOperate || !ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      const now = Date.now();
      const plan = planChannelMarkRead({
        latestSeq,
        userLastReadSeq,
        sentSeq: sent.current.seq,
        sentAt: sent.current.at,
        now,
      });
      if (plan.kind === "later") {
        timer = setTimeout(tick, plan.delayMs);
        return;
      }
      if (plan.kind === "none") return;
      sent.current = { seq: plan.seq, at: now };
      void markRead({
        environmentId,
        input: { channel: { ownerEnvironmentId: environmentId, channelId }, lastReadSeq: plan.seq },
      }).then((result) => {
        if (result._tag === "Failure" && sent.current.seq === plan.seq) {
          sent.current = { seq: 0, at: sent.current.at };
        }
      });
    };
    tick();
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [atEnd, canOperate, ready, latestSeq, userLastReadSeq, environmentId, channelId, markRead]);

  const failureToast = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };
  const openMember = (member: ChannelMemberRef, intent: SideThreadOpenIntent) =>
    openChannelMemberThread(navigate, memberPanelRef, member, intent);

  if (listed.status === "unavailable") {
    return (
      <ChannelFrame placement={placement} title={null}>
        <ChannelNotice>
          <T>This channel's environment is not connected or does not support channels.</T>
        </ChannelNotice>
      </ChannelFrame>
    );
  }
  if (listed.status === "missing") {
    return (
      <ChannelFrame placement={placement} title={null}>
        <ChannelNotice>
          <T>This channel no longer exists.</T>
        </ChannelNotice>
      </ChannelFrame>
    );
  }
  if (channel === null) {
    return (
      <ChannelFrame placement={placement} title={null}>
        <ChannelNotice>
          <Spinner size="sm" />
        </ChannelNotice>
      </ChannelFrame>
    );
  }

  const members = state?.members ?? [];
  // Members are the agents; the user is always in the channel too.
  const memberCount = (state === null ? channel.memberCount : members.length) + 1;
  const deliveryHeld = state?.deliveryHeld ?? channel.deliveryHeld;
  const environmentLabel =
    environments.find((environment) => environment.environmentId === environmentId)
      ?.environmentLabel ?? environmentId;

  const runMenu = async (action: ChannelMenuId) => {
    const api = readLocalApi();
    switch (action) {
      case "members":
      case "rename":
      case "description":
      case "info":
        setDialog(action);
        return;
      case "mute":
      case "unmute": {
        const result = await setMuted({
          environmentId,
          input: { channel: ref, muted: action === "mute" },
        });
        if (result._tag === "Failure") failureToast(gt`Could not change notifications`, result);
        return;
      }
      case "archive":
      case "unarchive": {
        if (action === "archive" && confirmArchive && api) {
          const confirmed = await settlePromise(() =>
            api.dialogs.confirm(gt`Archive channel "${{ name: channel.name }}"?`),
          );
          if (confirmed._tag === "Failure" || !confirmed.value) return;
        }
        const result = await setArchived({
          environmentId,
          input: { channel: ref, archived: action === "archive" },
        });
        if (result._tag === "Failure") {
          failureToast(
            action === "archive"
              ? gt`Could not archive the channel`
              : gt`Could not unarchive the channel`,
            result,
          );
        }
        return;
      }
      case "delete": {
        // It deletes the messages for everyone, so it always asks, whatever the thread setting says.
        if (!api) return;
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              gt`Delete channel "${{ name: channel.name }}"?`,
              gt`This permanently deletes its messages for everyone in it.`,
            ].join("\n"),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
        const result = await remove({ environmentId, input: { channel: ref } });
        if (result._tag === "Failure") {
          failureToast(gt`Could not delete the channel`, result);
          return;
        }
        clearChannelDraft(environmentId, channelId);
        if (placement.kind === "panel") placement.onClose();
        else void navigate({ to: "/" });
        return;
      }
    }
  };

  const openMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const api = readLocalApi();
    if (!api) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const items: ContextMenuItem<ChannelMenuId>[] = [
      { id: "members", label: gt`Members…`, icon: "user-plus" },
      {
        id: channel.muted ? "unmute" : "mute",
        label: channel.muted ? gt`Unmute channel` : gt`Mute channel`,
        ...(channel.muted ? {} : { detail: gt`Mentions still notify` }),
        icon: channel.muted ? "bell" : "bell-off",
        disabled: !canOperate,
      },
      { id: "rename", label: gt`Rename channel`, icon: "pencil", disabled: !canOperate },
      {
        id: "description",
        label: gt`Edit description`,
        icon: "text-align-start",
        disabled: !canOperate,
      },
      { id: "info", label: gt`Channel info`, icon: "settings" },
      {
        id: channel.archived ? "unarchive" : "archive",
        label: channel.archived ? gt`Unarchive channel` : gt`Archive channel`,
        icon: "archive",
        separatorBefore: true,
        disabled: !canOperate,
      },
      {
        id: "delete",
        label: gt`Delete channel`,
        icon: "trash",
        destructive: true,
        disabled: !canOperate,
      },
    ];
    void settlePromise(() =>
      api.contextMenu.show(items, { x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event)),
    ).then((clicked) => {
      if (clicked._tag === "Success" && clicked.value !== null) void runMenu(clicked.value);
    });
  };

  const saveText = async (kind: "rename" | "description", value: string) => {
    const result = await update({
      environmentId,
      input: { channel: ref, ...(kind === "rename" ? { name: value } : { description: value }) },
    });
    if (result._tag === "Success") return null;
    return (
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not save the change.`
    );
  };

  const release = async () => {
    setReleasing(true);
    const result = await releaseHold({ environmentId, input: { channel: ref } });
    setReleasing(false);
    if (result._tag === "Failure") failureToast(gt`Could not release the channel`, result);
  };

  const reactTo = async (message: ChannelMessage, kind: ChannelReactionKind, mine: boolean) => {
    const result = await react({
      environmentId,
      input: { channel: ref, messageId: message.id, kind, ...(mine ? { remove: true } : {}) },
    });
    failureToast(mine ? gt`Could not remove the reaction` : gt`Could not add the reaction`, result);
  };
  const pinTo = async (message: ChannelMessage, pinned: boolean) => {
    const result = await pinMessage({
      environmentId,
      input: { channel: ref, messageId: message.id, pinned },
    });
    failureToast(pinned ? gt`Could not pin the message` : gt`Could not unpin the message`, result);
  };
  const onReact = (message: ChannelMessage, kind: ChannelReactionKind, mine: boolean) =>
    void reactTo(message, kind, mine);
  const onPin = (message: ChannelMessage, pinned: boolean) => void pinTo(message, pinned);

  const setExpanded = (rootId: ChannelMessageId, open: boolean) => {
    const current = registry.get(expandedAtom);
    if (current.has(rootId) === open) return;
    const next = new Set(current);
    if (open) next.add(rootId);
    else next.delete(rootId);
    registry.set(expandedAtom, next);
  };

  /**
   * Brings a message into the list, paging back through history as far as it takes; a reply is
   * shown under its root, with the thread open.
   */
  const revealMessage = async (message: ChannelMessage) => {
    const viewAtom = channelEnvironment.view(environmentId, channelId);
    const rootId = message.replyTo?.id;
    const holds = (id: ChannelMessageId) =>
      registry.get(viewAtom).messages.some((m) => m.id === id);
    const held = () => holds(message.id) && (rootId === undefined || holds(rootId));
    while (!held() && registry.get(viewAtom).before !== null) {
      const result = await channelEnvironment.loadOlder(
        registry,
        environmentId,
        channelId,
        (input) => history(input),
      );
      if (result === null) return;
      if (result._tag === "Failure") {
        failureToast(gt`Could not load older messages`, result);
        return;
      }
    }
    if (!holds(message.id)) return;
    if (rootId !== undefined && holds(rootId)) setExpanded(rootId, true);
    const nonce = ++revealNonce.current;
    setReveal({ messageId: message.id, nonce });
    setTimeout(() => setReveal((current) => (current?.nonce === nonce ? null : current)), 2_000);
  };

  /** Brings a quoted message into view: by id when given and loaded, else by seq, paging back. */
  const revealQuoted = async (seq: number, messageId?: ChannelMessageId) => {
    const viewAtom = channelEnvironment.view(environmentId, channelId);
    const find = () => {
      const { messages, roots } = registry.get(viewAtom);
      return [...messages, ...roots.values()].find((message) =>
        messageId !== undefined && message.id === messageId ? true : message.seq === seq,
      );
    };
    while (find() === undefined) {
      const current = registry.get(viewAtom);
      if (current.before === null || (current.messages[0]?.seq ?? 0) <= seq) break;
      const result = await channelEnvironment.loadOlder(
        registry,
        environmentId,
        channelId,
        (input) => history(input),
      );
      if (result === null) return;
      if (result._tag === "Failure") {
        failureToast(gt`Could not load older messages`, result);
        return;
      }
    }
    const message = find();
    if (message === undefined) {
      toastManager.add({
        type: "warning",
        title: gt`Could not find the quoted message`,
        description: gt`It is not in this channel.`,
      });
      return;
    }
    await revealMessage(message);
  };

  const loadOlder = () => {
    void channelEnvironment
      .loadOlder(registry, environmentId, channelId, (input) => history(input))
      .then((result) => {
        if (result?._tag === "Failure") failureToast(gt`Could not load older messages`, result);
      });
  };

  return (
    <ChannelFrame
      placement={placement}
      title={
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            className="flex min-w-0 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            aria-haspopup="menu"
            onClick={openMenu}
            onContextMenu={(event) => {
              event.preventDefault();
              openMenu(event);
            }}
          >
            <span dir="auto" className="truncate">
              #{channel.name}
            </span>
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
          {channel.description && placement.kind === "page" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    dir="auto"
                    className="hidden min-w-0 truncate text-sm text-muted-foreground sm:block"
                  />
                }
              >
                {channel.description}
              </TooltipTrigger>
              <TooltipPopup side="bottom">{channel.description}</TooltipPopup>
            </Tooltip>
          ) : null}
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-md px-1 text-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => setDialog("members")}
          >
            {gt`${plural({ count: memberCount }, { one: part`${{ count: memberCount }} member`, other: part`${{ count: memberCount }} members` })}`}
          </button>
        </div>
      }
    >
      {state === null ? (
        <ChannelNotice>
          {view.failed ? <T>The channel could not be loaded.</T> : <Spinner size="sm" />}
        </ChannelNotice>
      ) : (
        <>
          <ChannelPinnedBar
            pins={state.pins}
            names={{ members, formerMembers: state.formerMembers }}
            timestampFormat={timestampFormat}
            canEdit={canOperate}
            onOpen={(pin) => void revealMessage(pin.message)}
            onUnpin={(pin) => onPin(pin.message, false)}
            onReact={onReact}
          />
          <ChannelMessageList
            environmentId={environmentId}
            channelId={channelId}
            messages={view.messages}
            pendingPosts={view.pendingPosts}
            roots={view.roots}
            expanded={expanded}
            onToggleThread={(root) => setExpanded(root.id, !expanded.has(root.id))}
            onOpenReply={(reply) => void revealMessage(reply)}
            onReply={(message) => {
              setReplyingTo(message);
              setExpanded(message.replyTo?.id ?? message.id, true);
            }}
            userLastReadSeq={userLastReadSeq}
            members={members}
            formerMembers={state.formerMembers}
            timestampFormat={timestampFormat}
            deliveryHeld={deliveryHeld}
            canReact={canOperate}
            onReact={onReact}
            pinnedIds={new Set(state.pins.map((pin) => pin.message.id))}
            onPin={onPin}
            reveal={reveal}
            canLoadOlder={view.before !== null && !view.loadingOlder}
            loadingOlder={view.loadingOlder}
            onLoadOlder={loadOlder}
            onAtEndChange={setAtEnd}
            onOpenMember={openMember}
            onCite={
              canOperate
                ? (citation, anchor, message) =>
                    composerRef.current?.cite(citation, anchor, message) ?? false
                : undefined
            }
            onOpenQuote={(seq) => void revealQuoted(seq)}
          />
        </>
      )}
      <ChannelComposer
        key={channelKey}
        environmentId={environmentId}
        channelId={channelId}
        channelName={channel.name}
        members={members}
        replyingTo={replyingTo}
        names={{ members, formerMembers: state?.formerMembers ?? [] }}
        onCancelReply={() => setReplyingTo(null)}
        onReplied={(rootId) => {
          setReplyingTo(null);
          setExpanded(rootId, true);
        }}
        blocked={canOperate ? null : gt`This connection cannot post in channels.`}
        handleRef={composerRef}
        onOpenCitation={(messageId, seq) => void revealQuoted(seq, messageId)}
        banner={
          deliveryHeld || reading ? (
            <>
              {deliveryHeld ? (
                <ChannelHoldBanner
                  text={gt`Delivery to agents is paused after 20 agent messages in a row. Post a message or release to deliver them.`}
                  releaseLabel={gt({ context: "verb, resumes delivery to agents" })`Release`}
                  releasing={releasing}
                  canRelease={canOperate}
                  onRelease={() => void release()}
                />
              ) : null}
              <ReadAloudBar scope={readAloudScope} />
            </>
          ) : null
        }
      />
      {dialog === "members" ? (
        <ChannelMembersDialog
          environmentId={environmentId}
          channelId={channelId}
          members={members}
          formerMembers={state?.formerMembers ?? []}
          permissionLevel={channel.permissionLevel}
          canEdit={canOperate}
          onOpenMember={(member) => {
            setDialog(null);
            openMember(member, "primary");
          }}
          onClose={() => setDialog(null)}
        />
      ) : dialog === "rename" || dialog === "description" ? (
        <ChannelTextDialog
          kind={dialog}
          initial={dialog === "rename" ? channel.name : channel.description}
          save={(value) => saveText(dialog, value)}
          onClose={() => setDialog(null)}
        />
      ) : dialog === "info" ? (
        <ChannelInfoDialog
          name={channel.name}
          environmentLabel={environmentLabel}
          permissionLevel={channel.permissionLevel}
          onClose={() => setDialog(null)}
        />
      ) : null}
      <ExpandedImageDialogHost threadKey={channelImagePreviewKey(environmentId, channelId)} />
    </ChannelFrame>
  );
}

function ChannelFrame(props: {
  readonly placement: ChannelPlacement;
  readonly title: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  if (props.placement.kind === "page") {
    return (
      <ChannelPageFrame panelRef={props.placement.panelRef} title={props.title}>
        {props.children}
      </ChannelPageFrame>
    );
  }
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center border-b border-border px-2 text-sm">
        {props.title ?? (
          <span className="px-1 text-muted-foreground">
            <T context="page title, a channel">Channel</T>
          </span>
        )}
      </div>
      {props.children}
    </div>
  );
}

function ChannelPageFrame(props: {
  readonly panelRef: ScopedThreadRef;
  readonly title: React.ReactNode;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const panelOpen = useChannelPanel(props.panelRef).open;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <WorkspacePageHeader
        electron={isElectron}
        reserveNativeControls={!panelOpen}
        className="relative bg-background"
      >
        <WorkspaceBreadcrumb ariaLabel={gt`Channel breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="min-w-0 [-webkit-app-region:no-drag]">
              {props.title ?? <T context="page title, a channel">Channel</T>}
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {panelOpen ? null : (
          <>
            <div className="min-w-0 flex-1" />
            <div
              className="flex items-center gap-1 [-webkit-app-region:no-drag]"
              data-workspace-titlebar-controls
            >
              <ChannelPanelToggle
                panelRef={props.panelRef}
                unavailableLabel={gt`Open an agent's thread first`}
              />
            </div>
          </>
        )}
      </WorkspacePageHeader>
      {props.children}
    </div>
  );
}
