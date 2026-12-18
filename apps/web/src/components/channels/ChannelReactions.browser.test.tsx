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
  {
    kind: "check" as const,
    by: [
      { kind: "agent" as const, ...reviewer, delivered: true },
      { kind: "user" as const, delivered: false },
    ],
  },
];

it("shows a pill per kind with who reacted, and toggles the user's own", async () => {
  const onToggle = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group/message relative p-20">
        <ChannelReactionPills
          reactions={reactions}
          names={{ members: [reviewer], formerMembers: [] }}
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
  const checked = screen.getByRole("button", { name: "Reviewer, you reacted with a check mark" });
  await expect.element(checked).toHaveAttribute("aria-pressed", "true");
  await userEvent.hover(checked);
  // The tooltip lists only who reacted, and whether each reaction reached the author yet.
  await expect.element(page.getByRole("img", { name: "Reached the author" })).toBeVisible();
  await expect
    .element(page.getByRole("img", { name: "Not delivered to the author yet" }))
    .toBeVisible();
  await expect
    .element(page.getByText("Reviewer reacted with a check mark"))
    .not.toBeInTheDocument();

  await userEvent.click(mine);
  await userEvent.click(checked);
  await userEvent.click(screen.getByRole("button", { name: "Thumbs down" }));
  expect(onToggle.mock.calls).toEqual([
    ["thumbs_up", true],
    ["check", true],
    ["thumbs_down", false],
  ]);
});
