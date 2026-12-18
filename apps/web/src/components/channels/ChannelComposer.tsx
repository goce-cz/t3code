import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  channelDraftMessage,
  channelInviteCandidates,
  channelInvitePrompt,
  channelMemberKey,
  channelMentionChip,
  channelMentionQuery,
  EMPTY_CHANNEL_DRAFT_MENTIONS,
  inviteChannelReference,
  withChannelMentionChip,
} from "@t3tools/client-runtime/state/channels";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ChannelId, ChannelMember, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon, AtSignIcon, PauseCircleIcon, UserPlusIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { collapseExpandedComposerCursor } from "~/composer-logic";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { channelEnvironment } from "~/state/channels";
import { useVisibleThreadShells } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";

import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../composerContextPresentation";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ChannelAgentAvatar } from "./ChannelAvatar";

type MentionCandidate =
  | { readonly kind: "channel"; readonly key: string }
  | { readonly kind: "here"; readonly key: string }
  | { readonly kind: "member"; readonly key: string; readonly member: ChannelMember }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly title: string;
    };

const CHANNEL_MENTION = "@channel";
const HERE_MENTION = "@here";
const NO_SKILLS: never[] = [];

const mentionNameOf = (title: string, fallback: string) =>
  `@${title.replace(/\s+/g, " ").trim() || fallback}`;

function noop() {}

/**
 * A channel's composer: Enter sends. A member picked from the `@` menu becomes a chip that is sent
 * as its mention token; a thread that is not a member is written as plain text, with an offer to
 * invite it.
 */
export function ChannelComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly channelId: ChannelId;
  readonly channelName: string;
  readonly members: ReadonlyArray<ChannelMember>;
  readonly blocked: string | null;
  readonly banner: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, channelId } = props;
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const [expandedCursor, setExpandedCursor] = useState(0);
  const [draft, setDraft] = useState(EMPTY_CHANNEL_DRAFT_MENTIONS);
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
  const post = useAtomCommand(channelEnvironment.post, { reportFailure: false });
  const invite = useAtomCommand(channelEnvironment.inviteMember, { reportFailure: false });
  const canInvite = useAtomValue(channelEnvironment.inviteMember.permissionAtom(environmentId));
  const locked = props.blocked !== null || posting;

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

  const mention = channelMentionQuery(text, expandedCursor);
  const query = mention !== null && dismissedAt !== mention.start ? mention.query : null;
  const shells = useVisibleThreadShells(query !== null && query.length > 0);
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
            },
            m,
          ).map((item) => ({
            kind: "thread" as const,
            key: item.id,
            threadId: item.thread.threadId,
            title: item.label,
          })),
        ];
  const active = Math.min(highlight, Math.max(candidates.length - 1, 0));
  const firstThread = candidates.findIndex((candidate) => candidate.kind === "thread");
  const prompt = channelInvitePrompt(draft, text);

  const pick = (candidate: MentionCandidate) => {
    if (mention === null) return;
    let inserted: string;
    if (candidate.kind === "thread") {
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
          gt`The thread could not be invited.`,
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

  const submit = async (value: string) => {
    if (locked || value.trim().length === 0) return;
    setPosting(true);
    const result = await post({
      environmentId,
      input: {
        channel: { ownerEnvironmentId: environmentId, channelId },
        text: channelDraftMessage(value, draft),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      setText("");
      setCursor(0);
      setExpandedCursor(0);
      setDraft(EMPTY_CHANNEL_DRAFT_MENTIONS);
      setInviteError(null);
      window.requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`The message could not be posted`,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
    });
  };
  const submitAfterDictation = () => speech.submitAfterDictation((value) => void submit(value));
  const submitDisabled =
    speech.preparing || (text.trim().length === 0 && !speech.blocksSubmission) || locked;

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
    if (key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
      if (!event.repeat) submitAfterDictation();
      return true;
    }
    return false;
  };

  const banner =
    props.banner || prompt !== null ? (
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          {props.banner}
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
          >
            {banner}
            <div className="relative">
              {candidates.length > 0 ? (
                <ul
                  role="listbox"
                  aria-label={gt`Mention`}
                  className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg"
                >
                  {candidates.map((candidate, index) => (
                    <li key={candidate.key} role="presentation">
                      {index === firstThread ? (
                        <div
                          role="presentation"
                          className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground"
                        >
                          {gt`Not in this channel`}
                        </div>
                      ) : null}
                      <button
                        type="button"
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
                        {candidate.kind === "channel" || candidate.kind === "here" ? (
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
                            <ChannelAgentAvatar
                              threadId={
                                candidate.kind === "member"
                                  ? candidate.member.threadId
                                  : candidate.threadId
                              }
                              size="message"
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
              <div className={composerMainSurfaceClassName()}>
                <TextFieldDictationCover speech={speech}>
                  <div ref={fieldRef} className="px-3.5 pt-3 pb-1">
                    <ComposerPromptEditorTiptap
                      ariaLabel={gt`Message ${{ channel: props.channelName }}`}
                      editorRef={editorRef}
                      value={text}
                      cursor={cursor}
                      richTextEnabled={richText}
                      fileMentions={false}
                      contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                      skills={NO_SKILLS}
                      disabled={locked || speech.freezesEditor}
                      placeholder={props.blocked ?? gt`Message #${{ channel: props.channelName }}`}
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
                      onPaste={noop}
                    />
                  </div>
                </TextFieldDictationCover>
                <div className="flex items-center justify-end gap-2 px-2.5 pb-2.5">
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

/** The bar that says agents are not woken until the user releases the channel. */
export function ChannelHoldBanner(props: {
  readonly onRelease: () => void;
  readonly releasing: boolean;
  readonly canRelease: boolean;
  readonly releaseLabel: string;
  readonly text: string;
}) {
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root variant="warning" density="comfortable">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <PauseCircleIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="min-w-0">{props.text}</span>
          </ComposerBanner.Content>
          {props.canRelease ? (
            <ComposerBanner.Actions>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={props.releasing}
                onClick={props.onRelease}
              >
                {props.releasing ? <Spinner size="sm" aria-hidden /> : null}
                {props.releaseLabel}
              </Button>
            </ComposerBanner.Actions>
          ) : null}
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
