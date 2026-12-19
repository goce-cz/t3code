import { channelKey } from "@t3tools/client-runtime/state/channels";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { ArchiveX, HashIcon, Trash2Icon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import type { ListedChannel } from "../../state/channels";
import { textDirection } from "../../textDirection";
import { useChannelActions } from "../channels/channelActions";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const CHANNEL_ACTIONS = [
  {
    action: "unarchive",
    label: msg("Unarchive"),
    channelLabel: ({ name }: { name: string }) => msg`Unarchive #${{ name }}`,
    Icon: ArchiveX,
  },
  {
    action: "delete",
    label: msg({ context: "verb, deletes a channel" })`Delete`,
    channelLabel: ({ name }: { name: string }) => msg`Delete #${{ name }}`,
    Icon: Trash2Icon,
  },
] as const;

/** Archived channels beside archived threads, with the same two ways out. */
export function ArchivedChannelsSection(props: {
  readonly channels: ReadonlyArray<ListedChannel>;
  /** Labels the row with its machine, as archived threads do when there is more than one. */
  readonly environmentLabelOf: ((channel: ListedChannel) => string) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const actions = useChannelActions();
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const handle = async (action: "unarchive" | "delete", channel: ListedChannel) => {
    const key = channelKey(channel);
    if (pendingKeys.has(key)) return;
    setPendingKeys((current) => new Set(current).add(key));
    await settlePromise(() => actions.run(channel, action));
    setPendingKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  const showMenu = async (
    channel: ListedChannel,
    position: { x: number; y: number },
    source: ReturnType<typeof contextMenuSourceOf>,
  ) => {
    const clicked = await settlePromise(
      async () =>
        (await readLocalApi()?.contextMenu.show(
          CHANNEL_ACTIONS.map(({ action, label }) => ({
            id: action,
            label: m(label),
            destructive: action === "delete",
          })),
          position,
          source,
        )) ?? null,
    );
    if (clicked._tag === "Success" && clicked.value !== null) void handle(clicked.value, channel);
  };

  return (
    <SettingsSection
      title={gt({ context: "settings section, archived channels" })`Channels`}
      icon={<HashIcon />}
    >
      {props.channels.map((channel) => {
        const key = channelKey(channel);
        const environmentLabel = props.environmentLabelOf?.(channel) ?? null;
        return (
          <SettingsRow
            key={key}
            className="rounded-none"
            onContextMenu={(event) => {
              event.preventDefault();
              void showMenu(
                channel,
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
            title={<span dir={textDirection(channel.name)}>#{channel.name}</span>}
            description={
              <span className={environmentLabel ? "block truncate" : undefined}>
                {environmentLabel ? `${environmentLabel} · ` : null}
                <T>
                  Created{" "}
                  <Var>
                    <RelativeTime timestamp={channel.createdAt} />
                  </Var>
                </T>
              </span>
            }
            control={
              <div className="flex shrink-0 items-center gap-2">
                {CHANNEL_ACTIONS.map(({ action, label, channelLabel, Icon }) => (
                  <SharedTooltipTrigger
                    key={action}
                    render={
                      <Button
                        type="button"
                        variant={action === "delete" ? "destructive-outline" : "outline"}
                        size="icon-sm"
                        aria-label={m(channelLabel({ name: channel.name }))}
                        disabled={pendingKeys.has(key)}
                        onClick={() => void handle(action, channel)}
                      />
                    }
                    label={m(label)}
                  >
                    <Icon className="size-3.5" />
                  </SharedTooltipTrigger>
                ))}
              </div>
            }
          />
        );
      })}
    </SettingsSection>
  );
}
