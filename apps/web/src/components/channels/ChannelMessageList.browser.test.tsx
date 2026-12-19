import {
  ChannelMessageId,
  EnvironmentId,
  type ChannelMessage,
  type ChannelMessageId as MessageId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ChannelMessageList, type ChannelMessageReveal } from "./ChannelMessageList";

const environmentId = EnvironmentId.make("environment-local");

const message = (seq: number, text: string, root?: number): ChannelMessage => ({
  id: ChannelMessageId.make(`message-${seq}`),
  seq,
  author: { kind: "user" },
  text,
  tags: [],
  createdAt: `2026-12-01T10:0${seq}:00.000Z`,
  ...(root === undefined
    ? {}
    : { replyTo: { id: ChannelMessageId.make(`message-${root}`), seq: root } }),
});

const messages = [
  message(1, "Should invoice numbers stay per-year?"),
  message(2, "Keep them per-year.", 1),
  message(3, "The smoke tests pass on staging."),
  message(4, "Agreed, per-year it is.", 1),
];

/** The list as the conversation drives it: threads open on demand and on following a trace. */
function Harness() {
  const [expanded, setExpanded] = useState<ReadonlySet<MessageId>>(new Set());
  const [reveal, setReveal] = useState<ChannelMessageReveal | null>(null);
  const toggle = (id: MessageId, open: boolean) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <div className="flex h-[600px] flex-col">
      <ChannelMessageList
        environmentId={environmentId}
        channelId="channel:a"
        messages={messages}
        pendingPosts={[]}
        roots={new Map()}
        expanded={expanded}
        onToggleThread={(root) => toggle(root.id, !expanded.has(root.id))}
        onOpenReply={(reply) => {
          if (reply.replyTo) toggle(reply.replyTo.id, true);
          setReveal({ messageId: reply.id, nonce: (reveal?.nonce ?? 0) + 1 });
        }}
        onReply={() => {}}
        userLastReadSeq={1}
        members={[]}
        formerMembers={[]}
        timestampFormat="24-hour"
        deliveryHeld={false}
        canReact
        onReact={() => {}}
        pinnedIds={new Set()}
        onPin={() => {}}
        reveal={reveal}
        canLoadOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
        onAtEndChange={() => {}}
        onOpenMember={() => {}}
      />
    </div>
  );
}

it("collapses a thread under its root, opens it from the summary and from the trace", async () => {
  await page.viewport(375, 700);
  await using screen = await render(
    <SharedTooltipProvider>
      <Harness />
    </SharedTooltipProvider>,
  );

  // Collapsed: the summary counts the replies; the late one leaves a trace in time.
  const summary = screen.getByRole("button", { name: /2 replies/ });
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("Keep them per-year.")).not.toBeInTheDocument();
  const trace = screen.getByRole("button", { name: /You replied to Should invoice numbers/ });
  await expect.element(trace).toBeVisible();

  await userEvent.click(summary);
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Keep them per-year.")).toBeVisible();
  await userEvent.click(summary);
  await expect.element(screen.getByText("Keep them per-year.")).not.toBeInTheDocument();

  // Following the trace opens the thread at the reply.
  await userEvent.click(trace);
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Agreed, per-year it is.")).toBeVisible();
});
