import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  channelDraftFromMessage,
  channelDraftMessage,
  channelInviteCandidates,
  channelInvitePrompt,
  channelMemberKey,
  channelMemberTitle,
  channelMentionChip,
  channelMentionQuery,
  channelMessageDisplay,
  channelMessagePreview,
  EMPTY_CHANNEL_DRAFT_MENTIONS,
  inviteChannelReference,
  withChannelMentionChip,
  type ChannelMentionTarget,
  type ChannelViewState,
} from "@t3tools/client-runtime/state/channels";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  isUnknownUnionMember,
  type ChannelId,
  ChannelMessageId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChannelMember, ChannelMessage } from "@t3tools/contracts/channel";
import {
  channelMessageWithCitations,
  type ChannelQuoteSource,
} from "@t3tools/shared/channelQuotes";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArrowUpIcon,
  AtSignIcon,
  PauseCircleIcon,
  PencilIcon,
  ReplyIcon,
  UserPlusIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type Ref,
} from "react";

import {
  collapseExpandedComposerCursor,
  extendReplacementRangeForTrailingSpace,
  formatAssistantCitationForComposer,
} from "~/composer-logic";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { DraftId } from "~/composerDraftStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { channelEnvironment } from "~/state/channels";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useFoldersPathSearch } from "~/state/queries";
import { threadOpens } from "~/state/threadOpens";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
} from "../chat/ComposerAttachmentStrip";
import { CitationSourceOpenerContext } from "../chat/AssistantCitationChip";
import { ComposerBanner } from "../chat/ComposerBanner";
import { composerSuggestionOptionId } from "../chat/ComposerCommandMenu";
import {
  isPreviewableComposerVideo,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import { openExpandedImagePreview } from "../chat/ExpandedImageDialog";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../composerContextPresentation";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ThreadAvatar } from "../ThreadAvatar";
import { readChannelDraft, updateChannelDraft } from "./channelDraftStore";
import { useChannelMemberStatuses } from "./channelMemberStatus";
import { channelImagePreviewKey } from "./ChannelMessageAttachments";
import { useChannelAttachments } from "./useChannelAttachments";

type MentionCandidate =
  | { readonly kind: "channel"; readonly key: string }
  | { readonly kind: "here"; readonly key: string }
  | { readonly kind: "member"; readonly key: string; readonly member: ChannelMember }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly title: string;
    }
  | {
      readonly kind: "file";
      readonly key: string;
      readonly path: string;
      readonly name: string;
      readonly folder: string;
      readonly project: string;
    };

const CHANNEL_MENTION = "@channel";
const HERE_MENTION = "@here";
const NO_SKILLS: never[] = [];
const FILES_PER_PROJECT = 8;
const NO_IDS: never[] = [];

const mentionNameOf = (title: string, fallback: string) =>
  `@${title.replace(/\s+/g, " ").trim() || fallback}`;

async function noCopy() {}

const draggingFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

export interface ChannelComposerHandle {
  /** Adds a chip quoting `citation` from `message`; false when the composer cannot take it. */
  readonly cite: (
    citation: AssistantCitation,
    anchor: AssistantCitationSourceAnchor,
    message: ChannelMessage,
  ) => boolean;
  /**
   * Loads one of the user's messages to edit in place of the draft, which comes back once the
   * edit is saved or cancelled; false when the composer cannot take it.
   */
  readonly edit: (message: ChannelMessage) => boolean;
}

/**
 * A channel's composer: Enter sends, or Mod+Enter where the send shortcut setting asks for it. A
 * member picked from the `@` menu becomes a chip that is sent as its mention token; a thread that
 * is not a member is written as plain text, with an offer to invite it. The draft is kept per
 * channel, so it survives leaving the channel and reloading; staged attachments are not.
 */
export function ChannelComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
  readonly channelName: string;
  readonly members: ReadonlyArray<ChannelMember>;
  /** The message a reply is being written to; sending posts in its thread. */
  readonly replyingTo: ChannelMessage | null;
  readonly names: Pick<ChannelViewState, "members" | "formerMembers">;
  readonly onCancelReply: () => void;
  readonly onReplied: (rootId: ChannelMessageId) => void;
  readonly blocked: string | null;
  readonly banner: ReactNode;
  readonly handleRef: Ref<ChannelComposerHandle>;
  /** Brings a cited message into view: by id, or by seq when it is not loaded. */
  readonly onOpenCitation: (messageId: ChannelMessageId, seq: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, channelId } = props;
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [saved] = useState(() => readChannelDraft(environmentId, channelId));
  const [text, setText] = useState(saved?.text ?? "");
  const [cursor, setCursor] = useState(() =>
    saved === null ? 0 : collapseExpandedComposerCursor(saved.text, saved.text.length),
  );
  const [expandedCursor, setExpandedCursor] = useState(saved?.text.length ?? 0);
  const [draft, setDraft] = useState(saved?.mentions ?? EMPTY_CHANNEL_DRAFT_MENTIONS);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [posting, setPosting] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<{
    readonly threadId: ThreadId;
    readonly message: string;
  } | null>(null);
  const [now] = useState(() => Date.now());
  const richText = useClientSettings((settings) => settings.composerRichTextEnabled);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const post = useAtomCommand(channelEnvironment.post, { reportFailure: false });
  const amend = useAtomCommand(channelEnvironment.amend, { reportFailure: false });
  const [editing, setEditing] = useState<ChannelMessage | null>(null);
  const stashed = useRef<{
    readonly text: string;
    readonly draft: typeof draft;
    readonly cited: Map<string, ChannelQuoteSource>;
  } | null>(null);
  const invite = useAtomCommand(channelEnvironment.inviteMember, { reportFailure: false });
  const canInvite = useAtomValue(channelEnvironment.inviteMember.permissionAtom(environmentId));
  const attachments = useChannelAttachments(environmentId);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const { resolvedTheme } = useTheme();
  const locked = props.blocked !== null || posting;
  // An edit changes the text only; its attachments stay as posted.
  const canAttach = attachments.canAttach && !locked && editing === null;
  const replyingTo = props.replyingTo;
  // Where each cited message sits and who wrote it, by id, for the quotes the draft sends.
  const cited = useRef(
    new Map<string, ChannelQuoteSource>(
      saved?.cited.map(({ messageId, ...source }) => [messageId, source]),
    ),
  );
  const suggestionListId = useId();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the draft to localStorage so it survives leaving the channel or reloading
  useEffect(() => {
    // An edit in progress is not the draft; the draft is kept as it was.
    if (editing !== null) return;
    updateChannelDraft(environmentId, channelId, {
      text,
      mentions: draft,
      cited: [...cited.current].map(([messageId, source]) => ({ messageId, ...source })),
    });
  }, [environmentId, channelId, text, draft, editing]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus into the editor when reply mode starts from a message's action
  useEffect(() => {
    if (replyingTo === null) return;
    window.requestAnimationFrame(() => editorRef.current?.focus());
  }, [replyingTo]);

  const replaceText = (next: string, nextExpandedCursor: number, focus: boolean) => {
    const nextCursor = collapseExpandedComposerCursor(next, nextExpandedCursor);
    setText(next);
    setCursor(nextCursor);
    setExpandedCursor(nextExpandedCursor);
    if (!focus) return;
    window.requestAnimationFrame(() => editorRef.current?.focusAt(nextCursor));
  };

  const speech = useTextFieldSpeech({
    environmentId,
    ownerKey: JSON.stringify(["channel", environmentId, channelId]),
    text,
    textareaRef,
    onTextChange: setText,
    disabled: locked,
    editor: {
      targetRef: fieldRef,
      readDraft: () => {
        const snapshot = editorRef.current?.readSnapshot();
        const value = snapshot?.value ?? text;
        const at = snapshot?.expandedCursor ?? expandedCursor;
        return {
          text: value,
          selection: editorRef.current?.readSelectionRange() ?? { start: at, end: at },
        };
      },
      commitDraft: (next, selection) => {
        editorRef.current?.requestSelectionRange(next, selection);
        replaceText(next, selection.start, false);
      },
    },
  });

  const mentionLabel = (target: ChannelMentionTarget) =>
    target.kind === "thread"
      ? mentionNameOf(channelMemberTitle(props.names, target) ?? target.threadId, target.threadId)
      : target.kind === "user"
        ? gt({ context: "a tag of the user in a channel message" })`@you`
        : `@${target.kind}`;
  const restoreDraft = () => {
    const previous = stashed.current;
    stashed.current = null;
    setEditing(null);
    setDraft(previous?.draft ?? EMPTY_CHANNEL_DRAFT_MENTIONS);
    cited.current = previous?.cited ?? new Map();
    const value = previous?.text ?? "";
    replaceText(value, value.length, true);
  };

  useImperativeHandle(props.handleRef, () => ({
    edit: (message) => {
      if (locked || speech.freezesEditor) return false;
      if (stashed.current === null) {
        stashed.current = {
          text: editorRef.current?.readSnapshot().value ?? text,
          draft,
          cited: new Map(cited.current),
        };
      }
      const loaded = channelDraftFromMessage(channelMessageDisplay(message).text, mentionLabel);
      setEditing(message);
      setDraft(loaded.mentions);
      cited.current = new Map();
      replaceText(loaded.text, loaded.text.length, true);
      return true;
    },
    cite: (citation, sourceAnchor, message) => {
      const editor = editorRef.current;
      if (locked || speech.freezesEditor || editor === null || message.seq === 0) return false;
      const author = isUnknownUnionMember(message.author) ? null : message.author;
      cited.current.set(message.id, {
        seq: message.seq,
        author:
          author === null
            ? null
            : author.kind === "user"
              ? { kind: "user" }
              : { kind: "thread", threadId: author.threadId },
        name:
          author === null
            ? "a former member"
            : author.kind === "user"
              ? "the user"
              : (channelMemberTitle(props.names, author) ?? author.threadId),
      });
      const value = editor.readSnapshot().value;
      const at = editor.readSelectionRange().start;
      const boundary = leadingBoundary(value, at);
      const token = formatAssistantCitationForComposer(citation);
      const end = extendReplacementRangeForTrailingSpace(value, at, token);
      const next = `${value.slice(0, at)}${boundary}${token}${value.slice(end)}`;
      editor.requestCitationComment({
        previousValue: value,
        value: next,
        citationStart: at + boundary.length,
        sourceAnchor,
        insertedSpaces: { before: boundary !== "", after: end === at },
      });
      replaceText(next, at + boundary.length + token.length, false);
      return true;
    },
  }));
  const citationSource = (citation: AssistantCitation) =>
    citation.environmentId === environmentId && citation.threadId === (channelId as string)
      ? (cited.current.get(citation.messageId) ?? null)
      : null;

  const mention = channelMentionQuery(text, expandedCursor);
  const query = mention !== null && dismissedAt !== mention.start ? mention.query : null;
  const shells = useVisibleThreadShells(query !== null);
  const projects = useProjects();
  // A channel has no project: files come from the projects its members here work in.
  const folders = new Map<string, string>();
  if (query !== null) {
    for (const member of props.members) {
      if (member.environmentId !== environmentId) continue;
      const shell = shells.find(
        (entry) => entry.environmentId === environmentId && entry.id === member.threadId,
      );
      const project = projects.find(
        (entry) => entry.environmentId === environmentId && entry.id === shell?.projectId,
      );
      if (!shell || !project) continue;
      const cwd = projectScriptCwd({
        project: { cwd: project.workspaceRoot },
        worktreePath: shell.worktreePath,
      });
      if (!folders.has(cwd)) folders.set(cwd, project.title);
    }
  }
  const fileSearch = useFoldersPathSearch({
    environmentId,
    cwds: [...folders.keys()],
    query:
      mention === null || query === null ? null : text.slice(mention.start + 1, expandedCursor),
    limit: FILES_PER_PROJECT,
  });
  const candidates: ReadonlyArray<MentionCandidate> =
    query === null
      ? []
      : [
          ...("channel".startsWith(query) ? [{ kind: "channel" as const, key: "channel" }] : []),
          ...("here".startsWith(query) ? [{ kind: "here" as const, key: "here" }] : []),
          ...props.members
            .filter((member) => member.title.toLowerCase().includes(query))
            .map((member) => ({
              kind: "member" as const,
              key: channelMemberKey(member),
              member,
            })),
          ...channelInviteCandidates(
            {
              shells,
              environmentId,
              members: props.members,
              query,
              now,
              threadOpens,
            },
            m,
          ).map((item) => ({
            kind: "thread" as const,
            key: item.id,
            threadId: item.thread.threadId,
            title: item.label,
          })),
          ...fileSearch.flatMap(({ cwd, entries }) =>
            entries
              .filter((entry) => entry.kind === "file")
              .map((entry) => {
                const slash = entry.path.lastIndexOf("/");
                return {
                  kind: "file" as const,
                  key: `file:${cwd}:${entry.path}`,
                  path: `${cwd.replace(/[\\/]+$/, "")}/${entry.path}`,
                  name: entry.path.slice(slash + 1),
                  folder: entry.path.slice(0, Math.max(0, slash)),
                  project: folders.get(cwd) ?? cwd,
                };
              }),
          ),
        ];
  const candidateRef = (candidate: MentionCandidate) =>
    candidate.kind === "member"
      ? candidate.member
      : candidate.kind === "thread"
        ? { environmentId, threadId: candidate.threadId }
        : null;
  const statuses = useChannelMemberStatuses(
    environmentId,
    candidates.flatMap((candidate) => candidateRef(candidate) ?? []),
  );
  const active = Math.min(highlight, Math.max(candidates.length - 1, 0));
  const firstThread = candidates.findIndex((candidate) => candidate.kind === "thread");
  const startsProject = (index: number) => {
    const candidate = candidates[index];
    const previous = candidates[index - 1];
    return (
      candidate?.kind === "file" &&
      (previous?.kind !== "file" || previous.project !== candidate.project)
    );
  };
  const prompt = channelInvitePrompt(draft, text);

  const pick = (candidate: MentionCandidate) => {
    if (mention === null) return;
    let inserted: string;
    if (candidate.kind === "file") {
      inserted = `${serializeComposerFileLink(candidate.path)} `;
    } else if (candidate.kind === "thread") {
      const name = mentionNameOf(candidate.title, candidate.threadId);
      inserted = `${name} `;
      setDraft({
        ...draft,
        references: [...draft.references, { name, threadId: candidate.threadId }],
      });
    } else {
      const chip =
        candidate.kind === "channel"
          ? channelMentionChip("<@channel>", CHANNEL_MENTION)
          : candidate.kind === "here"
            ? channelMentionChip("<@here>", HERE_MENTION)
            : channelMentionChip(
                `<@${candidate.member.threadId}>`,
                mentionNameOf(candidate.member.title, candidate.member.threadId),
              );
      inserted = `${chip.markdown} `;
      setDraft(withChannelMentionChip(draft, chip));
    }
    const next = text.slice(0, mention.start) + inserted + text.slice(expandedCursor);
    setHighlight(0);
    replaceText(next, mention.start + inserted.length, true);
  };

  const inviteReference = async (threadId: ThreadId) => {
    setInviting(true);
    setInviteError(null);
    const result = await invite({
      environmentId,
      input: {
        channel: { ownerEnvironmentId: environmentId, channelId },
        member: { environmentId, threadId },
      },
    });
    setInviting(false);
    if (result._tag === "Failure") {
      setInviteError({
        threadId,
        message:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not invite the thread.`,
      });
      return;
    }
    const current = editorRef.current?.readSnapshot();
    const joined = inviteChannelReference(draft, current?.value ?? text, threadId);
    setDraft(joined.draft);
    if (joined.text !== (current?.value ?? text)) {
      replaceText(joined.text, joined.text.length, true);
    }
  };

  const saveEdit = async (message: ChannelMessage, value: string) => {
    if (value.trim().length === 0) return;
    setPosting(true);
    const result = await amend({
      environmentId,
      input: {
        channel: { ownerEnvironmentId: environmentId, channelId },
        messageId: message.id,
        text: channelMessageWithCitations(channelDraftMessage(value, draft), citationSource),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      restoreDraft();
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not edit the message`,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };

  const submit = async (value: string) => {
    if (editing !== null) {
      if (!locked) await saveEdit(editing, value);
      return;
    }
    if (locked || attachments.busy) return;
    if (value.trim().length === 0 && attachments.count === 0) return;
    setPosting(true);
    const files = await attachments.uploaded();
    if (files === null) {
      setPosting(false);
      toastManager.add({
        type: "error",
        title: gt`Could not send the message`,
        description: gt`An attachment has not uploaded. Retry it or remove it, then send again.`,
      });
      return;
    }
    const rootId = replyingTo === null ? undefined : (replyingTo.replyTo?.id ?? replyingTo.id);
    const result = await post({
      environmentId,
      input: {
        channel: { ownerEnvironmentId: environmentId, channelId },
        text: channelMessageWithCitations(channelDraftMessage(value, draft), citationSource),
        ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
        ...(rootId === undefined ? {} : { replyTo: rootId }),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      if (rootId !== undefined) props.onReplied(rootId);
      attachments.clear(files.ids);
      setText("");
      setCursor(0);
      setExpandedCursor(0);
      setDraft(EMPTY_CHANNEL_DRAFT_MENTIONS);
      cited.current.clear();
      setInviteError(null);
      window.requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not post the message`,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };
  const submitAfterDictation = () => speech.submitAfterDictation((value) => void submit(value));
  const submitDisabled =
    speech.preparing ||
    (editing !== null && text.trim().length === 0) ||
    (text.trim().length === 0 && attachments.count === 0 && !speech.blocksSubmission) ||
    attachments.busy ||
    locked;

  const onPaste = (event: React.ClipboardEvent<HTMLElement>) => {
    if (!canAttach) return;
    const files = Array.from(event.clipboardData.files);
    const plainText = event.clipboardData.getData("text/plain");
    if (files.length === 0 || !shouldHandleComposerAttachmentPaste({ files, plainText })) return;
    event.preventDefault();
    event.stopPropagation();
    void attachments.add(files);
  };
  const videos = attachments.files.filter((file) =>
    isPreviewableComposerVideo(file, environmentId),
  );
  const otherFiles = attachments.files.filter((file) => !videos.includes(file));
  const previewFile = attachments.files.find((file) => file.id === previewFileId);
  const attachmentTarget = DraftId.make(`channel:${environmentId}:${channelId}`);

  const onCommandKeyDown = (key: string, event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return false;
    if (candidates.length > 0) {
      if (key === "ArrowDown" || key === "ArrowUp") {
        const step = key === "ArrowDown" ? 1 : -1;
        setHighlight((active + step + candidates.length) % candidates.length);
        return true;
      }
      if (key === "Enter" || key === "Tab") {
        const candidate = candidates[active];
        if (candidate) pick(candidate);
        return true;
      }
      if (key === "Escape" && mention !== null) {
        setDismissedAt(mention.start);
        return true;
      }
    }
    if (
      key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      (event.metaKey ||
        event.ctrlKey ||
        !composerRequiresModifier(sendShortcut, editorRef.current?.readSnapshot().value ?? text))
    ) {
      if (!event.repeat) submitAfterDictation();
      return true;
    }
    if (key === "Escape" && editing !== null) {
      restoreDraft();
      return true;
    }
    if (key === "Escape" && replyingTo !== null) {
      props.onCancelReply();
      return true;
    }
    return false;
  };

  const replyAuthor =
    replyingTo === null
      ? null
      : isUnknownUnionMember(replyingTo.author)
        ? gt`Former member`
        : replyingTo.author.kind === "user"
          ? gt({ context: "the user, as the author of the channel message being answered" })`you`
          : (channelMemberTitle(props.names, replyingTo.author) ?? gt`Former member`);
  const replyPreview =
    replyingTo === null
      ? null
      : channelMessagePreview(channelMessageDisplay(replyingTo).text, (target) =>
          target.kind === "user"
            ? gt({ context: "a tag of the user in a channel message" })`@you`
            : target.kind === "channel" || target.kind === "here"
              ? `@${target.kind}`
              : `@${channelMemberTitle(props.names, { threadId: target.threadId }) ?? target.threadId}`,
        );

  const banner =
    props.banner || prompt !== null || replyingTo !== null || editing !== null ? (
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          {props.banner}
          {editing !== null ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root variant="info" density="comfortable">
                <ComposerBanner.Row>
                  <ComposerBanner.Icon>
                    <PencilIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content>
                    <span className="min-w-0 truncate">
                      {gt`Editing your message. Esc to cancel.`}
                    </span>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    <ComposerBanner.Dismiss
                      type="button"
                      aria-label={gt`Cancel editing`}
                      onClick={restoreDraft}
                    />
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : replyingTo !== null ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root variant="info" density="comfortable">
                <ComposerBanner.Row>
                  <ComposerBanner.Icon>
                    <ReplyIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content>
                    <span dir="auto" className="min-w-0 truncate">
                      {gt`Replying to ${{ name: replyAuthor }}: ${{ text: replyPreview }}`}
                    </span>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    <ComposerBanner.Dismiss
                      type="button"
                      aria-label={gt`Cancel reply`}
                      onClick={props.onCancelReply}
                    />
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
          {prompt !== null ? (
            <ChannelInviteBanner
              text={
                inviteError?.threadId === prompt.threadId
                  ? inviteError.message
                  : gt`${{ name: prompt.name }} isn't in this channel.`
              }
              failed={inviteError?.threadId === prompt.threadId}
              inviteLabel={gt({ context: "verb, adds a thread to a channel" })`Invite`}
              dismissLabel={gt`Dismiss`}
              inviting={inviting}
              canInvite={canInvite && props.blocked === null}
              onInvite={() => void inviteReference(prompt.threadId)}
              onDismiss={() => {
                setDraft({ ...draft, dismissed: [...draft.dismissed, prompt.threadId] });
                if (inviteError?.threadId === prompt.threadId) setInviteError(null);
              }}
            />
          ) : null}
        </ComposerBanner.Column>
      </ComposerBanner.Dock>
    ) : null;

  return (
    <div className="shrink-0 px-3">
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <form
            tabIndex={-1}
            className="relative z-10 flex flex-col outline-none"
            onSubmit={(event) => {
              event.preventDefault();
              submitAfterDictation();
            }}
            onDragOverCapture={(event) => {
              if (!canAttach || !draggingFiles(event)) return;
              event.preventDefault();
              setDragOver(true);
            }}
            onDragLeaveCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragOver(false);
              }
            }}
            onDropCapture={(event) => {
              setDragOver(false);
              if (!canAttach || !draggingFiles(event)) return;
              event.preventDefault();
              event.stopPropagation();
              void attachments.add(Array.from(event.dataTransfer.files));
            }}
          >
            {canAttach ? (
              <ComposerAttachInput
                ref={attachInputRef}
                onPickFiles={(files) => void attachments.add(files)}
              />
            ) : null}
            {banner}
            <div className="relative">
              {candidates.length > 0 ? (
                <ul
                  id={suggestionListId}
                  role="listbox"
                  aria-label={gt`Mention`}
                  className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg"
                >
                  {candidates.map((candidate, index) => (
                    <li key={candidate.key} role="presentation">
                      {index === firstThread || startsProject(index) ? (
                        <div
                          role="presentation"
                          dir="auto"
                          className="truncate px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground"
                        >
                          {candidate.kind === "file"
                            ? gt`Files in ${{ project: candidate.project }}`
                            : gt`Not in this channel`}
                        </div>
                      ) : null}
                      <button
                        type="button"
                        id={composerSuggestionOptionId(suggestionListId, candidate.key)}
                        role="option"
                        aria-selected={index === active}
                        tabIndex={-1}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm",
                          index === active && "bg-accent text-accent-foreground",
                        )}
                        onPointerDown={(event) => event.preventDefault()}
                        onMouseMove={() => setHighlight(index)}
                        onClick={() => pick(candidate)}
                      >
                        {candidate.kind === "file" ? (
                          <>
                            <span className="flex size-7 shrink-0 items-center justify-center">
                              <PierreEntryIcon
                                pathValue={candidate.name}
                                kind="file"
                                theme={resolvedTheme}
                              />
                            </span>
                            <span dir="auto" className="shrink-0 truncate">
                              {candidate.name}
                            </span>
                            <span
                              dir="auto"
                              className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                            >
                              {candidate.folder}
                            </span>
                          </>
                        ) : candidate.kind === "channel" || candidate.kind === "here" ? (
                          <>
                            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                              <AtSignIcon aria-hidden className="size-4" />
                            </span>
                            <span className="shrink-0 font-medium">
                              {candidate.kind === "channel" ? CHANNEL_MENTION : HERE_MENTION}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {candidate.kind === "channel"
                                ? gt`Everyone in this channel`
                                : gt`Everyone not settled`}
                            </span>
                          </>
                        ) : (
                          <>
                            <ThreadAvatar
                              threadId={
                                candidate.kind === "member"
                                  ? candidate.member.threadId
                                  : candidate.threadId
                              }
                              size="message"
                              status={statuses.get(
                                channelMemberKey(
                                  candidate.kind === "member"
                                    ? candidate.member
                                    : { environmentId, threadId: candidate.threadId },
                                ),
                              )}
                            />
                            <span
                              dir="auto"
                              className={cn(
                                "min-w-0 flex-1 truncate",
                                candidate.kind === "thread" && "text-muted-foreground",
                              )}
                            >
                              {candidate.kind === "member"
                                ? candidate.member.title
                                : candidate.title}
                            </span>
                          </>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div
                className={cn(
                  composerMainSurfaceClassName(),
                  dragOver && "bg-accent/45 ring-1 ring-inset ring-primary/70",
                )}
              >
                <TextFieldDictationCover speech={speech}>
                  <div ref={fieldRef} className="px-3.5 pt-3 pb-1">
                    {attachments.images.length > 0 ||
                    attachments.preparing.length > 0 ||
                    videos.length > 0 ? (
                      <ComposerAttachmentMediaRow
                        images={attachments.images}
                        expandedImages={attachments.images}
                        preparingImages={attachments.preparing}
                        videos={videos}
                        pendingSnapShotAnimations={NO_IDS}
                        pendingSnapShotIds={NO_IDS}
                        uncommittedSnapShotIds={NO_IDS}
                        nonPersistedImageIds={NO_IDS}
                        snapShotAnimations={false}
                        supportsAttachmentUploads
                        maxFileAttachmentBytes={attachments.maxFileBytes}
                        environmentId={environmentId}
                        attachmentDraftTarget={attachmentTarget}
                        canOperateThread={!locked}
                        onExpandImage={(preview) =>
                          openExpandedImagePreview(
                            channelImagePreviewKey(environmentId, channelId),
                            preview,
                          )
                        }
                        onCopySnapshot={noCopy}
                        onSaveImageEdit={attachments.replaceImage}
                        onFileOpen={(file) => setPreviewFileId(file.id)}
                        onRemoveImage={attachments.remove}
                        onRemoveFile={attachments.remove}
                      />
                    ) : null}
                    {otherFiles.length > 0 ? (
                      <ComposerAttachmentFileList
                        files={otherFiles}
                        resolvedTheme={resolvedTheme}
                        supportsAttachmentUploads
                        maxFileAttachmentBytes={attachments.maxFileBytes}
                        fileStagingLimit={attachments.maxFileBytes}
                        environmentId={environmentId}
                        attachmentDraftTarget={attachmentTarget}
                        canOperateThread={!locked}
                        onPreviewFile={setPreviewFileId}
                        onRemoveFile={attachments.remove}
                      />
                    ) : null}
                    <CitationSourceOpenerContext
                      value={(citation) => {
                        const source = citationSource(citation);
                        if (source === null) return;
                        props.onOpenCitation(ChannelMessageId.make(citation.messageId), source.seq);
                      }}
                    >
                      <ComposerPromptEditorTiptap
                        ariaLabel={gt`Message ${{ channel: props.channelName }}`}
                        suggestionListId={suggestionListId}
                        activeSuggestionId={
                          candidates[active] === undefined
                            ? undefined
                            : composerSuggestionOptionId(suggestionListId, candidates[active].key)
                        }
                        editorRef={editorRef}
                        value={text}
                        cursor={cursor}
                        richTextEnabled={richText}
                        fileMentions={false}
                        contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                        skills={NO_SKILLS}
                        disabled={locked || speech.freezesEditor}
                        placeholder={
                          props.blocked ?? gt`Message #${{ channel: props.channelName }}`
                        }
                        className="max-h-64 min-h-[2lh]"
                        onChange={(
                          nextValue,
                          nextCursor,
                          nextExpandedCursor,
                          _adjacent,
                          _ids,
                          changed,
                        ) => {
                          setText(nextValue);
                          setCursor(nextCursor);
                          setExpandedCursor(nextExpandedCursor);
                          if (changed) setDismissedAt(null);
                        }}
                        onCommandKeyDown={onCommandKeyDown}
                        onCitationSubmitAndSend={() => {
                          if (submitDisabled) return false;
                          void submit(editorRef.current?.readSnapshot().value ?? text);
                          return true;
                        }}
                        onPaste={onPaste}
                      />
                    </CitationSourceOpenerContext>
                  </div>
                </TextFieldDictationCover>
                <div className="flex items-center gap-2 px-2.5 pb-2.5">
                  {canAttach ? (
                    <ComposerAttachButton onOpenPicker={() => attachInputRef.current?.click()} />
                  ) : null}
                  <span className="flex-1" />
                  <TextFieldSpeechControls speech={speech} disabled={locked} />
                  <button
                    type="submit"
                    className="flex size-8 items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:shadow-none active:inset-shadow-control-pressed disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none"
                    disabled={submitDisabled}
                    aria-label={posting ? gt`Posting message` : gt`Send message`}
                  >
                    {posting ? (
                      <Spinner size="sm" aria-hidden />
                    ) : (
                      <ArrowUpIcon aria-hidden className="size-4" />
                    )}
                  </button>
                </div>
              </div>
            </div>
          </form>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
      {previewFile ? (
        <ComposerFilePreviewDialog
          file={previewFile}
          onRemove={attachments.remove}
          onPreviewFileIdChange={setPreviewFileId}
        />
      ) : null}
      {/* The chat composer's bottom inset, so the card sits where the thread composer does. */}
      <div
        aria-hidden
        className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
      />
    </div>
  );
}

/** Offers to invite a thread the draft names but that is not a member, so sending tags it. */
function ChannelInviteBanner(props: {
  readonly text: string;
  readonly failed: boolean;
  readonly inviteLabel: string;
  readonly dismissLabel: string;
  readonly inviting: boolean;
  readonly canInvite: boolean;
  readonly onInvite: () => void;
  readonly onDismiss: () => void;
}) {
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant={props.failed ? "error" : "info"} density="comfortable">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <UserPlusIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span role={props.failed ? "alert" : undefined} dir="auto" className="min-w-0">
              {props.text}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            {props.canInvite ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={props.inviting}
                onClick={props.onInvite}
              >
                {props.inviting ? <Spinner size="sm" aria-hidden /> : null}
                {props.inviteLabel}
              </Button>
            ) : null}
            <ComposerBanner.Dismiss
              type="button"
              aria-label={props.dismissLabel}
              onClick={props.onDismiss}
            />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

/**
 * A bar above the composer that names the channel's state and the one action that ends it, such as
 * releasing held delivery or unarchiving.
 */
export function ChannelStateBanner(props: {
  readonly kind: "held" | "archived";
  readonly onAction: () => void;
  readonly busy: boolean;
  readonly canAct: boolean;
  readonly actionLabel: string;
  readonly text: string;
}) {
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        variant={props.kind === "held" ? "warning" : "default"}
        density="comfortable"
      >
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            {props.kind === "held" ? <PauseCircleIcon /> : <ArchiveIcon />}
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="min-w-0">{props.text}</span>
          </ComposerBanner.Content>
          {props.canAct ? (
            <ComposerBanner.Actions>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={props.busy}
                onClick={props.onAction}
              >
                {props.busy ? <Spinner size="sm" aria-hidden /> : null}
                {props.actionLabel}
              </Button>
            </ComposerBanner.Actions>
          ) : null}
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
