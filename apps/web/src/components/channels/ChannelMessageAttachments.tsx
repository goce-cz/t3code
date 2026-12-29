import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChannelMessage } from "@t3tools/contracts/channel";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { useGT } from "gt-react";
import { PaperclipIcon } from "lucide-react";

import { useAssetUrls } from "~/assets/assetUrls";
import { environmentSummaries } from "~/state/presentation";
import { isImageAttachment } from "~/types";

import { openExpandedImagePreview } from "../chat/ExpandedImageDialog";
import { buildExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { GuestMessageAttachments } from "../chat/GuestMessageAttachments";

/** The key a channel's image previews open under, so they close with its view. */
export const channelImagePreviewKey = (environmentId: EnvironmentId, channelId: string) =>
  `channel:${environmentId}:${channelId}`;

/**
 * A message's files: drawn when this environment holds them, named while they are only on another
 * one (on their way here, or on a build that does not send files).
 */
export function ChannelMessageAttachments(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: string;
  readonly message: ChannelMessage;
}) {
  const attachments = props.message.attachments ?? [];
  if (attachments.length === 0 || props.message.amendment?.text === "") return null;
  const elsewhere = props.message.attachmentsElsewhere;
  return elsewhere === undefined ? (
    <HeldAttachments
      environmentId={props.environmentId}
      channelId={props.channelId}
      attachments={attachments}
    />
  ) : (
    <AttachmentsElsewhere environmentId={elsewhere} attachments={attachments} />
  );
}

function HeldAttachments(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}) {
  const urls = useAssetUrls(
    props.environmentId,
    props.attachments.map((attachment) => ({
      _tag: "attachment" as const,
      attachmentId: attachment.id,
      fileName: attachment.name,
      mimeType: attachment.mimeType,
      disposition: isImageAttachment(attachment) ? ("inline" as const) : ("attachment" as const),
    })),
  );
  const urlById = new Map(
    props.attachments.flatMap((attachment, index) => {
      const url = urls[index];
      return url ? [[attachment.id, url] as const] : [];
    }),
  );
  const openImage = (attachment: ChatAttachment) => {
    const preview = buildExpandedImagePreview(
      props.attachments
        .filter(isImageAttachment)
        .map((image) => ({ ...image, previewUrl: urlById.get(image.id) ?? "" })),
      attachment.id,
    );
    if (preview) {
      openExpandedImagePreview(
        channelImagePreviewKey(props.environmentId, props.channelId),
        preview,
      );
    }
  };
  return (
    <div className="mt-1.5 [&>div]:items-start">
      <GuestMessageAttachments
        attachments={props.attachments}
        imageUrl={(attachment) => urlById.get(attachment.id)}
        onOpenImage={openImage}
        fileHref={(attachment) => urlById.get(attachment.id) ?? "#"}
      />
    </div>
  );
}

function AttachmentsElsewhere(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}) {
  const gt = useGT();
  const environments = useAtomValue(environmentSummaries.environmentsAtom);
  const machine =
    environments.find((environment) => environment.environmentId === props.environmentId)
      ?.environmentLabel ?? props.environmentId;
  return (
    <div className="mt-1.5 flex flex-col gap-0.5 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs text-muted-foreground">
      {props.attachments.map((attachment) => (
        <span key={attachment.id} className="flex min-w-0 items-center gap-1.5">
          <PaperclipIcon aria-hidden className="size-3 shrink-0" />
          <span dir="auto" className="truncate">
            {attachment.name}
          </span>
        </span>
      ))}
      <span>{gt`Attached on ${{ machine }} and not copied to this machine yet. Agents here are told the file exists.`}</span>
    </div>
  );
}
