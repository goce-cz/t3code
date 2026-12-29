import { uploadTooLargeMessage } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import type { ComposerFileAttachment, ComposerImageAttachment } from "~/composerDraftStore";
import { readResizeImageAttachments } from "~/hooks/useResizeImageAttachments";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  releaseDraftAttachment,
  releaseDraftAttachments,
  startAttachmentUpload,
} from "~/lib/attachmentUploadQueue";
import { MAX_COMPRESSIBLE_SOURCE_BYTES, prepareImageForAttachment } from "~/lib/imageCompression";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentPresentation } from "~/state/presentation";
import { usePreparedConnection } from "~/state/session";

import {
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  environmentFileUploadLimit,
  normalizeComposerImageFileMimeType,
} from "../chat/composerAttachmentFiles";
import type { PreparingComposerImage } from "../chat/preparingComposerImages";
import { toastManager } from "../ui/toast";

type Attachment = ComposerImageAttachment | ComposerFileAttachment;

/**
 * The files a channel draft carries. Each uploads to the channel's environment as it is added,
 * the way a thread draft's do; the post claims the uploads, and leaving drops them.
 */
export function useChannelAttachments(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  // Posts carry upload ids only, so a server that takes no uploads takes no attachments.
  const canAttach = (presentation?.serverConfig ?? null) !== null;
  const { maxFileAttachmentBytes: maxFileBytes, indirectRoute } = environmentFileUploadLimit(
    presentation?.serverConfig ?? null,
    connection,
  );
  const [attachments, setAttachments] = useState<ReadonlyArray<Attachment>>([]);
  const [preparing, setPreparing] = useState<ReadonlyArray<PreparingComposerImage>>([]);
  const held = useRef<ReadonlyArray<Attachment>>([]);
  const reserved = useRef(0);
  const preparingIds = useRef(new Set<string>());

  const update = (next: (current: ReadonlyArray<Attachment>) => ReadonlyArray<Attachment>) => {
    held.current = next(held.current);
    setAttachments(held.current);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a closed channel view drops its draft's uploads and previews
  useEffect(
    () => () => {
      releaseDraftAttachments(held.current);
      for (const attachment of held.current) {
        if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
      }
    },
    [],
  );

  const attach = (attachment: Attachment) => {
    update((current) => [...current, attachment]);
    startAttachmentUpload({ environmentId, image: attachment });
  };

  const add = async (files: ReadonlyArray<File>) => {
    if (!canAttach || files.length === 0) return;
    let error: string | null = null;
    const images: Array<PreparingComposerImage> = [];
    for (const file of files) {
      if (held.current.length + reserved.current >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        error = gt`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`;
        break;
      }
      const kind = classifyComposerAttachmentFile(file);
      if (kind === "unsupported-image") {
        error = gt`'${{ name: file.name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`;
      } else if (kind === "image") {
        if (file.size === 0 || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) {
          error = gt`'${{ name: file.name }}' could not be attached as an image.`;
          continue;
        }
        reserved.current += 1;
        const source = normalizeComposerImageFileMimeType(file);
        const image = { id: randomUUID(), name: source.name.trim() || "image", file: source };
        preparingIds.current.add(image.id);
        images.push({ ...image, hidden: false });
      } else if (maxFileBytes === null) {
        error = gt`This server does not support file attachments.`;
      } else if (file.size === 0) {
        error = gt`'${{ name: file.name }}' is empty or could not be read.`;
      } else if (file.size > maxFileBytes) {
        error = uploadTooLargeMessage(
          { name: file.name, sizeBytes: file.size },
          maxFileBytes,
          indirectRoute,
          m,
        );
      } else {
        const mimeType = composerFileAttachmentMimeType(file);
        attach({
          type: "file",
          id: randomUUID(),
          name: file.name.trim() || "file",
          mimeType,
          sizeBytes: file.size,
          file: file.type === mimeType ? file : new File([file], file.name, { type: mimeType }),
        });
      }
    }
    setPreparing((current) => [...current, ...images]);
    for (const image of images) {
      const prepared = await prepareImageForAttachment(
        image.file,
        PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
        {
          resize: readResizeImageAttachments(),
        },
      ).catch(() => null);
      reserved.current -= 1;
      const stillWanted = preparingIds.current.delete(image.id);
      setPreparing((current) => current.filter((entry) => entry.id !== image.id));
      if (!prepared?.ok) {
        error = gt`'${{ name: image.name }}' could not be attached as an image.`;
        continue;
      }
      if (!stillWanted) continue;
      attach({
        type: "image",
        id: image.id,
        name: image.name,
        mimeType: prepared.file.type,
        sizeBytes: prepared.file.size,
        previewUrl: URL.createObjectURL(prepared.file),
        file: prepared.file,
      });
    }
    if (error !== null) toastManager.add({ type: "error", title: error });
  };
  const remove = (id: string) => {
    if (preparingIds.current.delete(id)) {
      setPreparing((current) => current.filter((entry) => entry.id !== id));
      return;
    }
    const attachment = held.current.find((entry) => entry.id === id);
    if (!attachment) return;
    releaseDraftAttachment(attachment);
    if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
    update((current) => current.filter((entry) => entry.id !== id));
  };

  /** An annotated image takes the original's place and uploads again. */
  const replaceImage = async (id: string, file: File) => {
    const prepared = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize: readResizeImageAttachments(),
    }).catch(() => null);
    const previous = held.current.find((entry) => entry.id === id);
    if (!prepared?.ok || previous?.type !== "image") return null;
    releaseAttachmentUpload(id);
    URL.revokeObjectURL(previous.previewUrl);
    const image: ComposerImageAttachment = {
      ...previous,
      mimeType: prepared.file.type,
      sizeBytes: prepared.file.size,
      previewUrl: URL.createObjectURL(prepared.file),
      file: prepared.file,
    };
    update((current) => current.map((entry) => (entry.id === id ? image : entry)));
    startAttachmentUpload({ environmentId, image });
    return { src: image.previewUrl, file: image.file };
  };

  /** The uploads to post once all have finished, or null when one could not upload. */
  const uploaded = async () => {
    const current = held.current;
    if (current.length > 0) {
      await refreshExpiredAttachmentUploads({ environmentId, images: current });
    }
    const sent = getUploadedAttachments({ environmentId, images: current });
    return sent === null ? null : { ids: current.map((entry) => entry.id), attachments: sent };
  };

  /** After a post: the server holds its own copies, so the uploads and previews can go. */
  const clear = (ids: ReadonlyArray<string>) => {
    const posted = held.current.filter((entry) => ids.includes(entry.id));
    releaseDraftAttachments(posted);
    for (const attachment of posted) {
      if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
    }
    update((current) => current.filter((entry) => !ids.includes(entry.id)));
  };

  return {
    canAttach,
    maxFileBytes,
    images: attachments.filter((entry) => entry.type === "image"),
    files: attachments.filter((entry) => entry.type === "file"),
    preparing,
    busy: preparing.length > 0,
    count: attachments.length,
    add,
    remove,
    replaceImage,
    uploaded,
    clear,
  };
}
