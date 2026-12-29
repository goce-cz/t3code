import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { T, useGT, useMessages } from "gt-react";
import { HashIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  channelCreateEnvironmentIdsAtom,
  channelEnvironment,
  type ListedChannel,
} from "../../state/channels";
import { environmentSummaries } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export default function ChannelCreateDialog(props: {
  readonly onClose: () => void;
  readonly onCreated: (channel: ListedChannel) => void;
}) {
  const environmentIds = useAtomValue(channelCreateEnvironmentIdsAtom);
  const [chosenEnvironmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const environmentId =
    chosenEnvironmentId !== null && environmentIds.includes(chosenEnvironmentId)
      ? chosenEnvironmentId
      : (environmentIds[0] ?? null);
  if (environmentId === null) return null;
  return (
    <ChannelCreateForm
      {...props}
      environmentIds={environmentIds}
      environmentId={environmentId}
      onEnvironmentChange={setEnvironmentId}
    />
  );
}

function ChannelCreateForm(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentId: EnvironmentId;
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly onClose: () => void;
  readonly onCreated: (channel: ListedChannel) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = props;
  const usualMode = useEnvironmentSettings(
    environmentId,
    (settings) => resolveProjectSettings(settings, null).settings.defaultRuntimeMode,
  );
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [chosenMode, setMode] = useState<RuntimeMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = useAtomCommand(channelEnvironment.create, { reportFailure: false });
  const mode = chosenMode ?? usualMode;
  const label = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.environmentLabel ?? id;

  const submit = async () => {
    if (busy || name.trim().length === 0) return;
    setBusy(true);
    setError(null);
    const result = await create({
      environmentId,
      input: {
        ownerEnvironmentId: environmentId,
        name: name.trim(),
        description: description.trim(),
        permissionLevel: mode,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      props.onCreated({ ...result.value, environmentId });
      return;
    }
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not create the channel.`,
    );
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
            <DialogTitle>
              <span className="flex items-center gap-2">
                <HashIcon className="size-4" />
                <T>New channel</T>
              </span>
            </DialogTitle>
            <DialogDescription>
              <T>Agents can join only when they run with the channel's permission level.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Input
                aria-label={gt`Channel name`}
                placeholder={gt`Channel name`}
                dir="auto"
                autoFocus
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <Textarea
                aria-label={gt`Description`}
                placeholder={gt`What is this channel about?`}
                dir="auto"
                maxLength={500}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <div className="flex items-center justify-between gap-3 text-sm">
                <span>
                  <T>Permission level</T>
                </span>
                <Select
                  value={mode}
                  onValueChange={(value) => {
                    if (value) setMode(value);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Permission level`}>
                    <SelectValue>{m(runtimeModeConfig[mode].label)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {runtimeModeOptions.map((option) => (
                      <SelectItem key={option} value={option}>
                        {m(runtimeModeConfig[option].label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {props.environmentIds.length > 1 ? (
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span>
                    <T>Owner environment</T>
                  </span>
                  <Select
                    value={environmentId}
                    onValueChange={(value) => {
                      if (value) props.onEnvironmentChange(value);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Owner environment`}>
                      <SelectValue>{label(environmentId)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {props.environmentIds.map((id) => (
                        <SelectItem key={id} value={id}>
                          {label(id)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              {error !== null ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || name.trim().length === 0}>
              <T>Create channel</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
