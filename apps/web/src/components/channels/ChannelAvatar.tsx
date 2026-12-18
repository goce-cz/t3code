import { defaultThreadAvatar } from "@t3tools/client-runtime/state/thread-avatar";
import type { ThreadId } from "@t3tools/contracts";
import { UserIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ProjectIconGlyph } from "../ProjectFavicon";
import { TopStatusIcon } from "../sidebar/SidebarThreadRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ChannelMemberStatus } from "./channelMemberStatus";

/**
 * An agent's avatar: its thread's default icon and color, as it will appear on thread rows.
 * `status` adds the thread's sidebar status as a badge on its corner.
 */
export function ChannelAgentAvatar(props: {
  threadId: ThreadId;
  size: "message" | "marker";
  status?: ChannelMemberStatus | null | undefined;
}) {
  const avatar = (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-muted ring-background",
        props.size === "message" ? "size-7" : "size-4 ring-2",
      )}
    >
      <ProjectIconGlyph
        icon={defaultThreadAvatar(props.threadId)}
        className={props.size === "message" ? "size-4" : "size-2.5"}
      />
    </span>
  );
  const { status } = props;
  if (!status) return avatar;
  return (
    <span className="relative flex shrink-0">
      {avatar}
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={status.label}
            className={cn(
              "absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full bg-background",
              status.className,
            )}
          />
        }
        label={status.label}
        side="top"
      >
        <TopStatusIcon icon={status.icon} className="size-3 translate-y-0" />
      </SharedTooltipTrigger>
    </span>
  );
}

export function ChannelUserAvatar() {
  return (
    <span
      aria-hidden
      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary"
    >
      <UserIcon className="size-4" />
    </span>
  );
}
