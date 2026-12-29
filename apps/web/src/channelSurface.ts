import { ChannelId, EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** A channel as a right panel tab, read from the environment that owns it. */
export type ChannelSurface = {
  id: `channel:${string}`;
  kind: "channel";
  environmentId: EnvironmentId;
  channelId: ChannelId;
};

export interface ChannelSurfaceTarget {
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
}

/** One tab per channel, so opening it again focuses it. */
export function channelSurface(target: ChannelSurfaceTarget): ChannelSurface {
  return {
    id: `channel:${encodeURIComponent(target.environmentId)}:${encodeURIComponent(target.channelId)}`,
    kind: "channel",
    environmentId: target.environmentId,
    channelId: target.channelId,
  };
}

/** A saved channel surface with its id rebuilt, or null when its fields are not usable. */
export function decodeChannelSurface(surface: object): ChannelSurface | null {
  const { environmentId, channelId } = surface as Record<string, unknown>;
  if (
    typeof environmentId !== "string" ||
    typeof channelId !== "string" ||
    environmentId === "" ||
    channelId === ""
  ) {
    return null;
  }
  return channelSurface({
    environmentId: EnvironmentId.make(environmentId),
    channelId: ChannelId.make(channelId),
  });
}
