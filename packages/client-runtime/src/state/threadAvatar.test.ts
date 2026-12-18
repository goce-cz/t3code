import { describe, expect, it } from "vite-plus/test";

import { defaultThreadAvatar, THREAD_AVATAR_ICONS } from "./threadAvatar.ts";

describe("defaultThreadAvatar", () => {
  it("is stable for a thread id and varies across ids", () => {
    expect(defaultThreadAvatar("thread-1")).toEqual(defaultThreadAvatar("thread-1"));
    const avatars = new Set(
      Array.from({ length: 50 }, (_, index) => {
        const avatar = defaultThreadAvatar(`thread-${index}`);
        return `${avatar.name}:${avatar.color}`;
      }),
    );
    expect(avatars.size).toBeGreaterThan(30);
  });

  it("only uses the curated icons and never gray", () => {
    for (let index = 0; index < 200; index++) {
      const avatar = defaultThreadAvatar(`t-${index}`);
      expect(THREAD_AVATAR_ICONS).toContain(avatar.name);
      expect(avatar.color).not.toBe("gray");
    }
  });
});
