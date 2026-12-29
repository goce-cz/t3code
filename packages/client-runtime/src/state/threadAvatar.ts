import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectIconColor } from "@t3tools/contracts/project";

/** Names from the project icon picker; a small set keeps the glyphs distinct at avatar size. */
export const THREAD_AVATAR_ICONS = [
  "bot",
  "sparkles",
  "cpu",
  "rocket",
  "brain",
  "lightbulb",
  "compass",
  "leaf",
  "flame",
  "zap",
  "star",
  "puzzle",
  "target",
  "flag",
  "terminal",
  "bug",
] as const;

const AVATAR_COLORS = ProjectIconColor.literals.filter((color) => color !== "gray");

export interface ThreadAvatar {
  readonly kind: "lucide";
  readonly name: (typeof THREAD_AVATAR_ICONS)[number];
  readonly color: ProjectIconColor;
}

function hashThreadId(threadId: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < threadId.length; index++) {
    hash ^= threadId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** The avatar a thread has until it picks one: stable for its id on every client. */
export function defaultThreadAvatar(threadId: ThreadId | string): ThreadAvatar {
  const hash = hashThreadId(threadId);
  return {
    kind: "lucide",
    name: THREAD_AVATAR_ICONS[hash % THREAD_AVATAR_ICONS.length]!,
    color: AVATAR_COLORS[Math.floor(hash / THREAD_AVATAR_ICONS.length) % AVATAR_COLORS.length]!,
  };
}
