import { UserIcon } from "lucide-react";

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
