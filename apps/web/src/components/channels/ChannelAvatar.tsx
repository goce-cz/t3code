import { UserIcon } from "lucide-react";

import { cn } from "~/lib/utils";

export function ChannelUserAvatar(props: { readonly size?: "message" | "row" }) {
  const row = props.size === "row";
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-primary/12 text-primary",
        row ? "size-5" : "size-7",
      )}
    >
      <UserIcon className={row ? "size-3" : "size-4"} />
    </span>
  );
}
