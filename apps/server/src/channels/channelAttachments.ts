// oxlint-disable effecttsgo/node-builtin-import -- a received file is hashed as it streams from disk
import * as NodeCrypto from "node:crypto";

import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { extractedTextPath } from "../attachmentPaths.ts";
import {
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  removeAttachmentFiles,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  attachmentIsPendingUpload,
  claimPendingAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../provider/DocumentText.ts";

/** What storing a channel's files needs; a channel service without it takes no attachments. */
export type AttachmentStorage =
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | DocumentText.DocumentText;

// A channel's files are its own: their ids name the channel (`channel:<uuid>`), and threads get
// copies, because deleting a thread removes every file its messages reference.
const ownerOf = (channelId: string) => channelId;

/**
 * Claims the uploads among `attachments` for the channel. Others must already be the channel's,
 * as a retried post sends them.
 */
export const claimChannelAttachments = Effect.fn("channelAttachments.claim")(function* (
  channelId: string,
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const segment = toSafeThreadAttachmentSegment(ownerOf(channelId));
  const foreign = attachments.find(
    (attachment) =>
      !attachmentIsPendingUpload(attachment) &&
      parseThreadSegmentFromAttachmentId(attachment.id) !== segment,
  );
  if (foreign !== undefined) {
    return yield* Effect.fail(`Attachment '${foreign.name}' is not an upload for this channel.`);
  }
  return yield* claimPendingAttachments({ threadId: ownerOf(channelId), attachments }).pipe(
    Effect.mapError((error) => error.message),
  );
});

/** Whether the attachment id names the channel's own files (copies received keep their ids). */
export const isChannelAttachmentId = (channelId: string, attachmentId: string) =>
  parseThreadSegmentFromAttachmentId(attachmentId) ===
  toSafeThreadAttachmentSegment(ownerOf(channelId));

/** A file being received grows here until its size and hash are checked. */
const partialPath = (path: string) => `${path}.part`;

/** The channel's files, and what was received of files that did not complete. */
export const removeChannelAttachments = Effect.fn("channelAttachments.remove")(function* (
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    attachments,
    (attachment) => {
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      return path === null
        ? Effect.void
        : removeAttachmentFiles(fileSystem, path).pipe(
            Effect.andThen(fileSystem.remove(partialPath(path), { force: true })),
          );
    },
    { discard: true },
  ).pipe(Effect.ignore);
});

const sha256Of = (fileSystem: FileSystem.FileSystem, path: string) =>
  Effect.suspend(() => {
    const hash = NodeCrypto.createHash("sha256");
    return fileSystem.stream(path).pipe(
      Stream.runForEach((bytes) => Effect.sync(() => hash.update(bytes))),
      Effect.map(() => hash.digest("hex")),
    );
  });

/**
 * Up to `maxBytes` of a held file from `offset`, with the whole file's hash on the piece that
 * ends it; undefined when this environment does not hold it.
 */
export const readChannelAttachmentChunk = Effect.fn("channelAttachments.readChunk")(function* (
  attachmentId: string,
  offset: number,
  maxBytes: number,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
  if (path === null) return undefined;
  const info = yield* fileSystem.stat(path).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "File") return undefined;
  const size = Number(info.value.size);
  if (offset > size) return undefined;
  const length = Math.min(size - offset, maxBytes);
  const pieces =
    length === 0
      ? []
      : yield* fileSystem.stream(path, { offset, bytesToRead: length }).pipe(
          Stream.runCollect,
          Effect.map((chunks) => [...chunks]),
        );
  const data = new Uint8Array(length);
  let at = 0;
  for (const piece of pieces) {
    data.set(piece.subarray(0, length - at), at);
    at += piece.byteLength;
  }
  const ends = offset + length === size;
  return { size, data, ...(ends ? { sha256: yield* sha256Of(fileSystem, path) } : {}) };
});

/**
 * Adds a received piece to the attachment's partial file at `offset`. Returns the bytes now
 * held, which is less than `offset + data.length` when the partial file was lost (start over).
 */
export const writeChannelAttachmentChunk = Effect.fn("channelAttachments.writeChunk")(function* (
  attachment: ChatAttachment,
  offset: number,
  data: Uint8Array,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  if (path === null) return yield* Effect.fail(`Attachment '${attachment.name}' has no path.`);
  const partial = partialPath(path);
  if (offset === 0) {
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* fileSystem.writeFile(partial, data);
    return data.byteLength;
  }
  const held = yield* fileSystem.stat(partial).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  );
  if (held < offset) return 0;
  // A crash between writing a piece and recording it leaves it on disk twice otherwise.
  if (held > offset) yield* fileSystem.truncate(partial, offset);
  yield* fileSystem.writeFile(partial, data, { flag: "a" });
  return offset + data.byteLength;
});

/**
 * Makes a fully received file visible when its size and hash match what the sender stated;
 * otherwise discards it. Says whether it was kept.
 */
export const completeChannelAttachment = Effect.fn("channelAttachments.complete")(function* (
  attachment: ChatAttachment,
  size: number,
  sha256: string,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  if (path === null) return false;
  const partial = partialPath(path);
  const held = yield* fileSystem.stat(partial).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => -1),
  );
  const intact =
    held === size &&
    size === attachment.sizeBytes &&
    (yield* sha256Of(fileSystem, partial)) === sha256.toLowerCase();
  if (!intact) {
    yield* fileSystem.remove(partial, { force: true });
    return false;
  }
  yield* fileSystem.rename(partial, path);
  return true;
});

/** Forgets a partly received file, so its transfer starts over. */
export const discardPartialChannelAttachment = Effect.fn("channelAttachments.discardPartial")(
  function* (attachment: ChatAttachment) {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (path !== null) yield* fileSystem.remove(partialPath(path), { force: true });
  },
);

/**
 * Copies of the channel's files for one thread's message, under ids that `key` (the delivered
 * message) fixes, so a retried delivery reuses them. A file missing here is left out.
 */
export const copyChannelAttachmentsForThread = Effect.fn("channelAttachments.copyForThread")(
  function* (threadId: string, key: string, attachments: ReadonlyArray<ChatAttachment>) {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const documents = yield* DocumentText.DocumentText;
    const exists = (path: string) =>
      fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
    const copies = yield* Effect.forEach(attachments, (attachment) =>
      Effect.gen(function* () {
        const source = resolveAttachmentPath({ attachmentsDir, attachment });
        const base = createDeterministicAttachmentId(threadId, `${key}:${attachment.id}`);
        if (source === null || base === null || !(yield* exists(source))) return [];
        const extension = parseAttachmentFileExtension(attachment.id);
        const copy = {
          ...attachment,
          id: ChatAttachmentId.make(extension === null ? base : `${base}-${extension}`),
        } as ChatAttachment;
        const target = resolveAttachmentPath({ attachmentsDir, attachment: copy });
        if (target === null) return [];
        if (!(yield* exists(target))) {
          yield* fileSystem.copyFile(source, target);
          const sidecar = extractedTextPath(source);
          if (yield* exists(sidecar)) {
            yield* fileSystem.copyFile(sidecar, extractedTextPath(target)).pipe(Effect.ignore);
          } else {
            yield* documents.ensure(target);
          }
        }
        return [copy];
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("A channel attachment could not be copied for delivery", {
            attachmentId: attachment.id,
            cause,
          }).pipe(Effect.as([])),
        ),
      ),
    );
    return copies.flat();
  },
);
