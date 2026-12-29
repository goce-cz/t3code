import { createFileRoute } from "@tanstack/react-router";

import { ChannelPage } from "../components/channels/ChannelPage";

// Three segments on purpose: two would collide with `/$environmentId/$threadId`.
export const Route = createFileRoute("/_chat/channels/$environmentId/$channelId")({
  component: ChannelPage,
});
