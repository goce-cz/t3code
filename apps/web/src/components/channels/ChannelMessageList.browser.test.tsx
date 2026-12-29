import {
  ChannelMessageId,
  EnvironmentId,
  type ChannelMessageId as MessageId,
} from "@t3tools/contracts/baseSchemas";
import type { ChannelMessage } from "@t3tools/contracts/channel";
import { useState } from "react";
import { formatChannelQuote } from "@t3tools/shared/channelQuotes";
import { expect, it, vi } from "vite-plus/test";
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
function Harness(props: {
  readonly messages?: ReadonlyArray<ChannelMessage>;
  readonly onCite?: Parameters<typeof ChannelMessageList>[0]["onCite"];
  readonly onOpenQuote?: (seq: number) => void;
}) {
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
        messages={props.messages ?? messages}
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
        onEdit={undefined}
        onWithdraw={undefined}
        reveal={reveal}
        canLoadOlder={false}
        loadingOlder={false}
        onLoadOlder={() => {}}
        onAtEndChange={() => {}}
        onOpenMember={() => {}}
        onCite={props.onCite}
        onOpenQuote={props.onOpenQuote ?? (() => {})}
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

it("cites a selection from a message and shows a sent quote that leads to its source", async () => {
  const onCite = vi.fn(() => true);
  const onOpenQuote = vi.fn();
  const quoting = message(
    5,
    `${formatChannelQuote({ seq: 3, author: { kind: "user" }, name: "the user", text: "The smoke tests pass." })}\n\nGood news, see [the report](https://example.com/report).`,
  );
  await using screen = await render(
    <SharedTooltipProvider>
      <Harness messages={[...messages, quoting]} onCite={onCite} onOpenQuote={onOpenQuote} />
    </SharedTooltipProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Go to the quoted message from You" }));
  expect(onOpenQuote).toHaveBeenCalledWith(3);

  await userEvent.tripleClick(screen.getByText("The smoke tests pass on staging."));
  await userEvent.click(page.getByRole("button", { name: "Cite selection in composer" }));
  expect(onCite).toHaveBeenCalledWith(
    expect.objectContaining({ text: "The smoke tests pass on staging.", messageId: "message-3" }),
    expect.anything(),
    expect.objectContaining({ seq: 3 }),
  );

  // Option held as the mouse lets go cites without the button; Command also asks for dictation.
  const citeButton = page.getByRole("button", { name: "Cite selection in composer" });
  onCite.mockClear();
  const staging = screen.getByText("The smoke tests pass on staging.");
  await userEvent.keyboard("{Alt>}");
  await userEvent.dragAndDrop(staging, staging, {
    sourcePosition: { x: 1, y: 8 },
    targetPosition: { x: 120, y: 8 },
  });
  await userEvent.keyboard("{/Alt}");
  await vi.waitFor(() => expect(onCite).toHaveBeenCalledOnce());
  expect(onCite).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: "message-3" }),
    expect.not.objectContaining({ dictate: true }),
    expect.anything(),
  );
  await expect.element(citeButton).not.toBeInTheDocument();

  onCite.mockClear();
  const link = screen.getByRole("link", { name: "the report" }).element() as HTMLAnchorElement;
  // Chromium drops the click that ends a selection inside a link; others send it, as here without href.
  link.removeAttribute("href");
  const clicks: number[] = [];
  link.addEventListener("click", (event) => clicks.push(event.detail));
  // On the last word, clear of the link's icon.
  const { width, height } = link.getBoundingClientRect();
  await userEvent.dblClick(link, {
    modifiers: ["ControlOrMeta"],
    position: { x: width - 8, y: height / 2 },
  });
  await vi.waitFor(() => expect(onCite).toHaveBeenCalledOnce());
  expect(onCite).toHaveBeenCalledWith(
    expect.objectContaining({ text: "report" }),
    expect.objectContaining({ dictate: true }),
    expect.objectContaining({ seq: 5 }),
  );
  // The first click selects nothing, so it stays the link's; the one that selected does not.
  expect(clicks).toEqual([1]);
});
