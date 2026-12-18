import { defaultThreadAvatar } from "@t3tools/client-runtime/state/thread-avatar";
import type { ThreadId } from "@t3tools/contracts";
import { UserIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ProjectIconGlyph } from "../ProjectFavicon";

/** An agent's avatar: its thread's default icon and color, as it will appear on thread rows. */
export function ChannelAgentAvatar(props: { threadId: ThreadId; size: "message" | "marker" }) {
  return (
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
