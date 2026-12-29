import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { channelMemberKey } from "@t3tools/client-runtime/state/channels";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ChannelId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChannelFormerMember, ChannelMember } from "@t3tools/contracts/channel";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { UsersIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useDestinationThreadShells } from "../../state/entities";
import { channelEnvironment } from "../../state/channels";
import { useAtomCommand } from "../../state/use-atom-command";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { ThreadAvatar } from "../ThreadAvatar";
import { useChannelMemberStatuses } from "./channelMemberStatus";
import {
  effectiveMemberChanges,
  type PendingMemberChange,
  toggleMemberChange,
} from "./ChannelDialogs.logic";

/** Renames the channel or edits its description; `save` answers with an error or null. */
export function ChannelTextDialog(props: {
  readonly kind: "rename" | "description";
  readonly initial: string;
  readonly save: (value: string) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(props.initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rename = props.kind === "rename";
  const submit = async () => {
    if (busy || (rename && value.trim().length === 0)) return;
    setBusy(true);
    const failure = await props.save(value.trim());
    setBusy(false);
    if (failure === null) props.onClose();
    else setError(failure);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{rename ? gt`Rename channel` : gt`Edit description`}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {rename ? (
              <Input
                aria-label={gt`Channel name`}
                dir="auto"
                autoFocus
                maxLength={80}
                value={value}
                onChange={(event) => setValue(event.target.value)}
              />
            ) : (
              <Textarea
                aria-label={gt`Description`}
                dir="auto"
                autoFocus
                maxLength={500}
                value={value}
                onChange={(event) => setValue(event.target.value)}
              />
            )}
            {error !== null ? (
              <p role="alert" className="mt-2 text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || (rename && value.trim().length === 0)}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function ChannelInfoDialog(props: {
  readonly name: string;
  readonly environmentLabel: string;
  readonly permissionLevel: RuntimeMode;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <span dir="auto">#{props.name}</span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">
              <T>Owner environment</T>
            </dt>
            <dd className="truncate">{props.environmentLabel}</dd>
            <dt className="text-muted-foreground">
              <T>Permission level</T>
            </dt>
            <dd>{m(runtimeModeConfig[props.permissionLevel].label)}</dd>
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">
            <T>Only agents that run with this permission level can be members.</T>
          </p>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Members of one channel: mark members to remove and threads of the owner environment to invite,
 * then save. Nothing reaches the channel, or its agents, before the user saves.
 */
export function ChannelMembersDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly formerMembers: ReadonlyArray<ChannelFormerMember>;
  readonly permissionLevel: RuntimeMode;
  readonly canEdit: boolean;
  readonly onOpenMember: (member: ChannelMember) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, channelId } = props;
  const threads = useDestinationThreadShells(true);
  const statuses = useChannelMemberStatuses(environmentId, props.members);
  const invite = useAtomCommand(channelEnvironment.inviteMember, { reportFailure: false });
  const remove = useAtomCommand(channelEnvironment.removeMember, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<ReadonlyMap<string, PendingMemberChange>>(new Map());
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<ReadonlyArray<string>>([]);
  const channel = { ownerEnvironmentId: environmentId, channelId };
  const memberKeys = new Set(props.members.map(channelMemberKey));
  const changes = effectiveMemberChanges(pending, memberKeys);
  const changeByKey = new Map(changes.map((change) => [channelMemberKey(change.member), change]));
  const pendingInvites = changes.filter((change) => change.kind === "invite");
  const needle = query.trim().toLowerCase();
  const candidates = threads
    .filter((thread) => {
      const key = channelMemberKey({ environmentId, threadId: thread.id });
      return (
        thread.environmentId === environmentId &&
        thread.archivedAt === null &&
        !memberKeys.has(key) &&
        !changeByKey.has(key) &&
        (needle.length === 0 || thread.title.toLowerCase().includes(needle))
      );
    })
    .slice(0, 50);
  const formerMembers = props.formerMembers.filter(
    (former) => !changeByKey.has(channelMemberKey(former)),
  );
  const invitable = (former: ChannelFormerMember) =>
    threads.some(
      (thread) =>
        thread.environmentId === former.environmentId &&
        thread.id === former.threadId &&
        thread.archivedAt === null,
    );

  const toggle = (change: PendingMemberChange) =>
    setPending(toggleMemberChange(new Map(changeByKey), change));
  const close = () => {
    if (!saving) props.onClose();
  };
  const save = async () => {
    if (saving || changes.length === 0) return;
    setSaving(true);
    setErrors([]);
    const outcomes = await Promise.all(
      changes.map(async (change) => {
        const input = {
          channel,
          member: { environmentId: change.member.environmentId, threadId: change.member.threadId },
        };
        const result =
          change.kind === "invite"
            ? await invite({ environmentId, input })
            : await remove({ environmentId, input });
        if (result._tag === "Success") return null;
        const reason =
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not save the change.`;
        return {
          change,
          error:
            change.kind === "invite"
              ? gt`Could not invite ${{ name: change.title }}: ${{ reason }}`
              : gt`Could not remove ${{ name: change.title }}: ${{ reason }}`,
        };
      }),
    );
    const failed = outcomes.filter((outcome) => outcome !== null);
    setSaving(false);
    if (failed.length === 0) {
      props.onClose();
      return;
    }
    setPending(new Map(failed.map(({ change }) => [channelMemberKey(change.member), change])));
    setErrors(failed.map(({ error }) => error));
  };

  const undoButton = (change: PendingMemberChange) => (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      aria-label={
        change.kind === "invite"
          ? gt`Do not invite ${{ name: change.title }}`
          : gt`Keep ${{ name: change.title }}`
      }
      disabled={saving}
      onClick={() => toggle(change)}
    >
      <T>Undo</T>
    </Button>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <UsersIcon className="size-4" />
              <T>Members</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            {gt`You are in every channel. Agents must run with ${{ mode: m(runtimeModeConfig[props.permissionLevel].label) }} to join.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="flex flex-col gap-1">
            {props.members.length === 0 && pendingInvites.length === 0 ? (
              <li className="py-2 text-sm text-muted-foreground">
                <T>No threads yet.</T>
              </li>
            ) : null}
            {props.members.map((member) => {
              const key = channelMemberKey(member);
              const removal = changeByKey.get(key);
              return (
                <li key={key} className="flex items-center gap-2 rounded-md px-1 py-1">
                  <button
                    type="button"
                    disabled={saving}
                    className={cn(
                      "flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-sm hover:underline disabled:cursor-default",
                      removal !== undefined && "text-muted-foreground line-through",
                    )}
                    onClick={() => props.onOpenMember(member)}
                  >
                    <ThreadAvatar
                      threadId={member.threadId}
                      size="message"
                      status={statuses.get(key)}
                    />
                    <span dir="auto" className="truncate">
                      {member.title}
                    </span>
                  </button>
                  {removal !== undefined ? (
                    <>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        <T>Will be removed</T>
                      </span>
                      {undoButton(removal)}
                    </>
                  ) : props.canEdit ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Remove ${{ name: member.title }}`}
                      disabled={saving}
                      onClick={() => toggle({ kind: "remove", member, title: member.title })}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </li>
              );
            })}
            {pendingInvites.map((change) => (
              <li
                key={channelMemberKey(change.member)}
                className="flex items-center gap-2 rounded-md px-1 py-1 text-sm"
              >
                <ThreadAvatar threadId={change.member.threadId} size="message" />
                <span dir="auto" className="min-w-0 flex-1 truncate">
                  {change.title}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  <T>Will be invited</T>
                </span>
                {undoButton(change)}
              </li>
            ))}
          </ul>
          {formerMembers.length > 0 ? (
            <div className="mt-4 flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Left the channel</T>
              </span>
              <ul className="flex flex-col gap-1">
                {formerMembers.map((former) => (
                  <li
                    key={channelMemberKey(former)}
                    className="flex items-center gap-2 rounded-md px-1 py-1 text-sm text-muted-foreground"
                  >
                    <ThreadAvatar threadId={former.threadId} size="message" />
                    <span dir="auto" className="min-w-0 flex-1 truncate">
                      {former.title}
                    </span>
                    {props.canEdit && invitable(former) ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={saving}
                        onClick={() =>
                          toggle({
                            kind: "invite",
                            member: {
                              environmentId: former.environmentId,
                              threadId: former.threadId,
                            },
                            title: former.title,
                          })
                        }
                      >
                        <T>Invite again</T>
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {props.canEdit ? (
            <div className="mt-4 flex flex-col gap-2">
              <span className="text-sm font-medium">
                <T>Invite a thread</T>
              </span>
              <Input
                aria-label={gt`Search threads`}
                placeholder={gt`Search threads`}
                dir="auto"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <ul className="flex max-h-64 flex-col gap-px overflow-y-auto">
                {candidates.map((thread) => (
                  <li key={thread.id}>
                    <button
                      type="button"
                      disabled={saving}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 text-left text-sm hover:bg-accent disabled:cursor-default disabled:opacity-64"
                      onClick={() =>
                        toggle({
                          kind: "invite",
                          member: { environmentId, threadId: thread.id },
                          title: thread.title,
                        })
                      }
                    >
                      <ThreadAvatar threadId={thread.id} size="message" />
                      <span dir="auto" className="min-w-0 flex-1 truncate">
                        {thread.title}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {m(runtimeModeConfig[thread.runtimeMode].label)}
                      </span>
                    </button>
                  </li>
                ))}
                {candidates.length === 0 ? (
                  <li className="py-2 text-sm text-muted-foreground">
                    <T>No threads to invite.</T>
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}
          {errors.length > 0 ? (
            <div
              role="alert"
              className="mt-3 flex flex-col gap-1 text-sm text-destructive-foreground"
            >
              {errors.map((error) => (
                <p key={error}>{error}</p>
              ))}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {props.canEdit ? (
            <>
              <Button type="button" variant="outline" disabled={saving} onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                disabled={saving || changes.length === 0}
                onClick={() => void save()}
              >
                {saving ? (
                  <>
                    <Spinner aria-hidden />
                    <T>Saving…</T>
                  </>
                ) : changes.length === 0 ? (
                  <T>Save changes</T>
                ) : (
                  gt`${plural(
                    { count: changes.length },
                    {
                      one: part`Save ${{ count: changes.length }} change`,
                      other: part`Save ${{ count: changes.length }} changes`,
                    },
                  )}`
                )}
              </Button>
            </>
          ) : (
            <Button type="button" variant="outline" onClick={props.onClose}>
              <T>Close</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
