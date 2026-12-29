import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";

import { attachSidebarTree } from "../../lib/sidebarTree";
import { cn } from "../../lib/utils";
import { useUiStateStore } from "../../uiStateStore";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { resolveHeadingStatus } from "./SidebarThreadGroup";
import { resolveThreadStatusPresentation } from "./SidebarThreadRow";
import { TopStatusIcon } from "../ThreadAvatar";

/**
 * Heads the whole thread list so it can fold away like Channels. Folded, it shows the most urgent
 * status of the listed threads, the way a folded thread group's heading does.
 */
export function SidebarThreadsSectionHeader(props: {
  expanded: boolean;
  onToggle: () => void;
  /** The threads whose rows the folded list hides; parked shelves are left out. */
  threads: readonly EnvironmentThreadShell[];
}) {
  const gt = useGT();
  const localLastVisitedAtById = useUiStateStore((state) =>
    props.expanded ? null : state.threadLastVisitedAtById,
  );
  const headingStatus = localLastVisitedAtById
    ? resolveHeadingStatus(props.threads, localLastVisitedAtById)
    : null;
  const status = headingStatus
    ? resolveThreadStatusPresentation(gt, { ...headingStatus, woke: false })
    : null;
  return (
    <ul ref={attachSidebarTree} role="presentation" className="flex flex-col gap-px">
      <li className="mx-0.5 list-none">
        <CollapsibleSectionHeader
          data-sidebar-row="shelf:threads"
          data-testid="sidebar-threads-toggle"
          expanded={props.expanded}
          onClick={props.onToggle}
          accessory={
            status ? (
              <span
                className={cn(
                  "flex",
                  status.icon === "waiting" ? "text-info-foreground" : status.className,
                )}
              >
                <TopStatusIcon icon={status.icon} />
                <span className="sr-only"> {status.label}</span>
              </span>
            ) : undefined
          }
        >
          {gt({ context: "sidebar section" })`Threads`}
        </CollapsibleSectionHeader>
      </li>
    </ul>
  );
}
