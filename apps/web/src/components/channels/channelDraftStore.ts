import { type ChannelId, type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChannelMessage } from "@t3tools/contracts/channel";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "~/hooks/useLocalStorage";

const ChannelDraft = Schema.Struct({
  text: Schema.String,
  mentions: Schema.Struct({
    tokens: Schema.Array(Schema.Struct({ contextId: Schema.String, token: Schema.String })),
    references: Schema.Array(Schema.Struct({ name: Schema.String, threadId: ThreadId })),
    dismissed: Schema.Array(ThreadId),
  }),
  /** Where each cited message sits and who wrote it, by message id. */
  cited: Schema.Array(
    Schema.Struct({
      messageId: Schema.String,
      seq: Schema.Number,
      author: Schema.NullOr(
        Schema.Union([
          Schema.Struct({ kind: Schema.Literal("user") }),
          Schema.Struct({ kind: Schema.Literal("thread"), threadId: Schema.String }),
        ]),
      ),
      name: Schema.String,
    }),
  ),
  /** The message a reply is being written to. */
  replyTo: Schema.NullOr(ChannelMessage),
});
export type ChannelDraft = typeof ChannelDraft.Type;

const EMPTY_DRAFT: ChannelDraft = {
  text: "",
  mentions: { tokens: [], references: [], dismissed: [] },
  cited: [],
  replyTo: null,
};

const STORAGE_PREFIX = "t3code:channel-draft:v1:";
const WRITE_DELAY_MS = 300;

const storageKey = (environmentId: EnvironmentId, channelId: ChannelId) =>
  `${STORAGE_PREFIX}${JSON.stringify([environmentId, channelId])}`;

const isEmpty = (draft: ChannelDraft) =>
  draft.text.trim() === "" &&
  draft.mentions.tokens.length === 0 &&
  draft.mentions.references.length === 0 &&
  draft.replyTo === null;

// Each channel's draft has its own key, so tabs only overwrite drafts of channels they edit.
const cache = new Map<string, ChannelDraft | null>();
const unsaved = new Set<string>();
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let listening = false;

function load(key: string): ChannelDraft | null {
  try {
    return getLocalStorageItem(key, ChannelDraft);
  } catch {
    return null;
  }
}

function flush() {
  if (writeTimer !== null) clearTimeout(writeTimer);
  writeTimer = null;
  for (const key of unsaved) {
    const draft = cache.get(key) ?? null;
    try {
      if (draft === null) removeLocalStorageItem(key);
      else setLocalStorageItem(key, draft, ChannelDraft);
    } catch (error) {
      console.error("[CHANNEL DRAFT] Could not save the draft.", error);
    }
  }
  unsaved.clear();
}

function listen() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("pagehide", flush);
  window.addEventListener("storage", (event) => {
    if (event.key === null) {
      for (const key of cache.keys()) if (!unsaved.has(key)) cache.delete(key);
    } else if (event.key.startsWith(STORAGE_PREFIX) && !unsaved.has(event.key)) {
      cache.delete(event.key);
    }
  });
}

/** The channel's unsent draft, as this tab last left it or as storage holds it. */
export function readChannelDraft(
  environmentId: EnvironmentId,
  channelId: ChannelId,
): ChannelDraft | null {
  listen();
  const key = storageKey(environmentId, channelId);
  if (!cache.has(key)) cache.set(key, load(key));
  return cache.get(key) ?? null;
}

/** Changes part of the channel's draft; storage follows shortly after, and on leaving the page. */
export function updateChannelDraft(
  environmentId: EnvironmentId,
  channelId: ChannelId,
  patch: Partial<ChannelDraft>,
): void {
  const key = storageKey(environmentId, channelId);
  const next = { ...(readChannelDraft(environmentId, channelId) ?? EMPTY_DRAFT), ...patch };
  cache.set(key, isEmpty(next) ? null : next);
  unsaved.add(key);
  if (writeTimer === null) writeTimer = setTimeout(flush, WRITE_DELAY_MS);
}

export function clearChannelDraft(environmentId: EnvironmentId, channelId: ChannelId): void {
  const key = storageKey(environmentId, channelId);
  cache.set(key, null);
  unsaved.add(key);
  flush();
}
