import { type ChatAttachment, ChatAttachmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { extractedTextPath } from "../attachmentPaths.ts";
import {
  createDeterministicAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  removeAttachmentFiles,
  resolveAttachmentPath,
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

export const removeChannelAttachments = Effect.fn("channelAttachments.remove")(function* (
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    attachments,
    (attachment) => {
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      return path === null ? Effect.void : removeAttachmentFiles(fileSystem, path);
    },
    { discard: true },
  ).pipe(Effect.ignore);
});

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
