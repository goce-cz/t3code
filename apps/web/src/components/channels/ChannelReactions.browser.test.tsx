import {
  ChannelMessageId,
  EnvironmentId,
  ThreadId,
  type ChannelMember,
  type ChannelPin,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ChannelPinnedBar } from "./ChannelPinnedBar";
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
  await page.viewport(1024, 700);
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
  await expect.element(page.getByText("· delivered", { exact: true })).toBeVisible();
  await expect.element(page.getByText("· not delivered yet", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("Reviewer reacted with a check mark"))
    .not.toBeInTheDocument();

  await userEvent.click(mine);
  await userEvent.click(checked);
  await userEvent.click(screen.getByRole("button", { name: "Check mark", exact: true }));
  // The bar holds only the quick reactions; the rest are in the message's menu.
  await expect.element(screen.getByRole("button", { name: "Thumbs down" })).not.toBeInTheDocument();
  expect(onToggle.mock.calls).toEqual([
    ["thumbs_up", true],
    ["check", true],
    ["check", true],
  ]);
});

it("pins from the picker, and lists the pins in a bar that opens and unpins them", async () => {
  await page.viewport(375, 700);
  const onTogglePin = vi.fn();
  const onOpen = vi.fn();
  const onUnpin = vi.fn();
  const pin = (seq: number, text: string, author: ChannelPin["message"]["author"]): ChannelPin => ({
    message: {
      id: ChannelMessageId.make(`message-${seq}`),
      seq,
      author,
      text,
      tags: [],
      createdAt: "2026-12-18T10:00:00.000Z",
      ...(seq === 2 ? { reactions } : {}),
    },
    pinnedBy: { kind: "user" },
    pinnedAt: "2026-12-18T11:00:00.000Z",
  });
  const pins = [
    pin(2, "<@user> Drop the `nickname` column?\nIt cannot be undone.", {
      kind: "agent",
      environmentId,
      threadId: reviewer.threadId,
    }),
    pin(1, "Blocked on CI.", { kind: "user" }),
  ];
  await using screen = await render(
    <SharedTooltipProvider>
      <ChannelPinnedBar
        pins={pins}
        names={{ members: [reviewer], formerMembers: [] }}
        timestampFormat="24-hour"
        canEdit
        onOpen={onOpen}
        onUnpin={onUnpin}
        onReact={vi.fn()}
      />
      <div className="group/message relative min-h-20 p-4 sm:p-20">
        <ChannelReactionPicker
          reactions={[]}
          onToggle={vi.fn()}
          pinned={false}
          onTogglePin={onTogglePin}
        />
      </div>
    </SharedTooltipProvider>,
  );

  // Collapsed: the count and the newest pin's first line, mentions named.
  const summary = screen.getByRole("button", { name: /2 pinned/ });
  expect(summary.element().textContent).toBe("2 pinned@you Drop the nickname column?");
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(summary);
  await expect.element(screen.getByText("Reviewer", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Blocked on CI.")).toBeVisible();
  await userEvent.click(screen.getByText("Blocked on CI."));
  const unpins = screen.getByRole("button", { name: "Unpin from channel" });
  await userEvent.click(unpins.first());
  expect(onOpen.mock.calls.map(([opened]) => opened.message.seq)).toEqual([1]);
  expect(onUnpin.mock.calls.map(([unpinned]) => unpinned.message.seq)).toEqual([2]);

  // At phone width the hover picker gives way to the message's actions button.
  await expect
    .element(screen.getByRole("toolbar", { name: "React to this message" }))
    .not.toBeInTheDocument();
  await page.viewport(1024, 700);
  await userEvent.click(screen.getByRole("button", { name: "Pin to channel" }));
  expect(onTogglePin).toHaveBeenCalledTimes(1);
});
