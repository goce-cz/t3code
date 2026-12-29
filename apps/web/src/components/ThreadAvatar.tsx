import { defaultThreadAvatar } from "@t3tools/client-runtime/state/thread-avatar";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AlarmClockIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  UnplugIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "~/projectIconColors";
import {
  AlarmClockFilledIcon,
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "./Icons";
import { ProjectIconGlyph } from "./ProjectFavicon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: CircleHelpFilledIcon,
  action: UserAlertFilledIcon,
  request: UserFilledIcon,
  approval: ShieldAlertFilledIcon,
  failed: CircleAlertFilledIcon,
  done: CircleCheckFilledIcon,
  woke: AlarmClockFilledIcon,
  snoozed: AlarmClockIcon,
  settled: CircleCheckIcon,
} as const;

export type TopStatusIconName = keyof typeof TOP_STATUS_ICONS;

export function TopStatusIcon(props: { icon: TopStatusIconName; className?: string | undefined }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  return (
    <Icon aria-hidden className={cn("size-3.5 shrink-0 -translate-y-[0.5px]", props.className)} />
  );
}

/** A thread status as the sidebar shows it: label, icon and color. */
export interface ThreadAvatarStatus {
  readonly label: string;
  readonly icon: TopStatusIconName;
  readonly className: string;
}

const AVATAR_SIZES = {
  message: {
    avatar: "size-7",
    glyph: "size-4",
    badge: "-right-1 -bottom-1 size-3.5",
    icon: "size-3",
  },
  row: {
    avatar: "size-5",
    glyph: "size-3",
    badge: "-right-1 -bottom-1 size-2.5",
    icon: "size-2",
  },
  marker: { avatar: "size-4 ring-2", glyph: "size-2.5", badge: "", icon: "" },
} as const;

/**
 * A thread's avatar: its default icon and color, the same in channels and on sidebar rows.
 * `status` adds the thread's status as a badge on its corner, its label as the badge's tooltip.
 */
export function ThreadAvatar(props: {
  threadId: ThreadId;
  size: keyof typeof AVATAR_SIZES;
  status?: ThreadAvatarStatus | null | undefined;
  /** The surface behind the avatar, which the badge cuts out of it. */
  surface?: "background" | "sidebar" | undefined;
}) {
  const sizes = AVATAR_SIZES[props.size];
  const icon = defaultThreadAvatar(props.threadId);
  const avatar = (
    <span
      aria-hidden
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-full ring-background",
        props.surface === "sidebar" ? "bg-sidebar" : "bg-background",
        projectIconColorClassName(icon.color),
        sizes.avatar,
      )}
    >
      <span className="absolute inset-0 rounded-full bg-current opacity-20" />
      <ProjectIconGlyph icon={icon} className={cn("relative", sizes.glyph)} />
    </span>
  );
  const { status } = props;
  if (!status || props.size === "marker") return avatar;
  return (
    <span className="relative flex shrink-0">
      {avatar}
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={status.label}
            className={cn(
              "absolute flex items-center justify-center rounded-full",
              props.surface === "sidebar" ? "bg-sidebar" : "bg-background",
              sizes.badge,
              status.className,
            )}
          />
        }
        label={status.label}
        side="top"
      >
        <TopStatusIcon icon={status.icon} className={cn(sizes.icon, "translate-y-0")} />
      </SharedTooltipTrigger>
    </span>
  );
}
