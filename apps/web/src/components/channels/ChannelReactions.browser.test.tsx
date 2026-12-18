import { EnvironmentId, ThreadId, type ChannelMember } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ChannelReactionPicker, ChannelReactionPills } from "./ChannelReactions";

const environmentId = EnvironmentId.make("environment-local");
const reviewer: ChannelMember = {
  environmentId,
  threadId: ThreadId.make("thread-review"),
  title: "Reviewer",
  lastReadSeq: 0,
};
const reactions = [
  {
    kind: "thumbs_up" as const,
    by: [{ kind: "user" as const }, { kind: "agent" as const, ...reviewer }],
  },
  { kind: "check" as const, by: [{ kind: "agent" as const, ...reviewer }] },
];

it("shows a pill per kind with who reacted, and toggles the user's own", async () => {
  const onToggle = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group/message relative p-20">
        <ChannelReactionPills
          reactions={reactions}
          membersByKey={new Map([[`${environmentId}\u0000${reviewer.threadId}`, reviewer]])}
          canReact
          onToggle={onToggle}
        />
        <ChannelReactionPicker reactions={reactions} onToggle={onToggle} />
      </div>
    </SharedTooltipProvider>,
  );

  const mine = screen.getByRole("button", { name: "you, Reviewer reacted with thumbs up" });
  await expect.element(mine).toHaveAttribute("aria-pressed", "true");
  await expect.element(mine).toHaveTextContent("2");
  const theirs = screen.getByRole("button", { name: "Reviewer reacted with a check mark" });
  await expect.element(theirs).toHaveAttribute("aria-pressed", "false");
  await userEvent.hover(theirs);
  await expect.element(page.getByText("Reviewer reacted with a check mark").last()).toBeVisible();

  await userEvent.click(mine);
  await userEvent.click(theirs);
  await userEvent.click(screen.getByRole("button", { name: "Thumbs down" }));
  expect(onToggle.mock.calls).toEqual([
    ["thumbs_up", true],
    ["check", false],
    ["thumbs_down", false],
  ]);
});
