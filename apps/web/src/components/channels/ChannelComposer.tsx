import {
  channelMemberKey,
  channelMentionQuery,
  channelMentionsToTokens,
} from "@t3tools/client-runtime/state/channels";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ChannelId, ChannelMember, EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon, AtSignIcon, PauseCircleIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { channelEnvironment } from "~/state/channels";
import { useAtomCommand } from "~/state/use-atom-command";
import { markdownProseDirection } from "~/textDirection";

import { ComposerBanner } from "../chat/ComposerBanner";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { ChannelAgentAvatar } from "./ChannelAvatar";

interface PickedMention {
  readonly name: string;
  readonly token: string;
}

type MentionCandidate =
  | { readonly kind: "channel"; readonly key: string }
  | { readonly kind: "member"; readonly key: string; readonly member: ChannelMember };

const CHANNEL_MENTION = "@channel";

const mentionNameOf = (member: ChannelMember) =>
  `@${member.title.replace(/\s+/g, " ").trim() || member.threadId}`;

/**
 * A plain composer for one channel: Enter sends. A member picked from the `@` menu shows as its
 * name and is sent as a mention token while that name stays written in full.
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
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState<ReadonlyArray<PickedMention>>([]);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [posting, setPosting] = useState(false);
  const post = useAtomCommand(channelEnvironment.post, { reportFailure: false });
  const locked = props.blocked !== null || posting;
  const speech = useTextFieldSpeech({
    environmentId,
    ownerKey: JSON.stringify(["channel", environmentId, channelId]),
    text,
    textareaRef,
    onTextChange: setText,
    disabled: locked,
  });

  const mention = channelMentionQuery(text, caret);
  const candidates: ReadonlyArray<MentionCandidate> =
    mention === null || dismissedAt === mention.start
      ? []
      : [
          ...("channel".startsWith(mention.query)
            ? [{ kind: "channel" as const, key: "channel" }]
            : []),
          ...props.members
            .filter((member) => member.title.toLowerCase().includes(mention.query))
            .map((member) => ({
              kind: "member" as const,
              key: channelMemberKey(member),
              member,
            })),
        ];
  const active = Math.min(highlight, Math.max(candidates.length - 1, 0));

  const pick = (candidate: MentionCandidate) => {
    if (mention === null) return;
    const name = candidate.kind === "channel" ? CHANNEL_MENTION : mentionNameOf(candidate.member);
    const token = candidate.kind === "channel" ? "<@channel>" : `<@${candidate.member.threadId}>`;
    const inserted = `${name} `;
    const next = text.slice(0, mention.start) + inserted + text.slice(caret);
    const nextCaret = mention.start + inserted.length;
    setText(next);
    setCaret(nextCaret);
    setHighlight(0);
    setPicked([...picked, { name, token }]);
    window.requestAnimationFrame(() => {
      const field = textareaRef.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const submit = async (value: string) => {
    if (locked || value.trim().length === 0) return;
    setPosting(true);
    const result = await post({
      environmentId,
      input: {
        channel: { ownerEnvironmentId: environmentId, channelId },
        text: channelMentionsToTokens(value, picked),
      },
    });
    setPosting(false);
    if (result._tag === "Success") {
      setText("");
      setCaret(0);
      setPicked([]);
      window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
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
  const syncCaret = (field: HTMLTextAreaElement) => setCaret(field.selectionStart);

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
            {props.banner ? (
              <ComposerBanner.Dock>
                <ComposerBanner.Column>{props.banner}</ComposerBanner.Column>
              </ComposerBanner.Dock>
            ) : null}
            <div className="relative">
              {candidates.length > 0 ? (
                <ul
                  role="listbox"
                  aria-label={gt`Channel members`}
                  className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg"
                >
                  {candidates.map((candidate, index) => (
                    <li key={candidate.key} role="presentation">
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
                        {candidate.kind === "channel" ? (
                          <>
                            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                              <AtSignIcon aria-hidden className="size-4" />
                            </span>
                            <span className="shrink-0 font-medium">{CHANNEL_MENTION}</span>
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {gt`Everyone in this channel`}
                            </span>
                          </>
                        ) : (
                          <>
                            <ChannelAgentAvatar
                              threadId={candidate.member.threadId}
                              size="message"
                            />
                            <span dir="auto" className="min-w-0 flex-1 truncate">
                              {candidate.member.title}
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
                  <textarea
                    ref={textareaRef}
                    dir={markdownProseDirection(text)}
                    rows={2}
                    className="field-sizing-content max-h-64 min-h-[2lh] w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-base text-foreground outline-none wrap-anywhere placeholder:text-muted-foreground/70 disabled:opacity-64 sm:text-sm"
                    aria-label={gt`Message ${{ channel: props.channelName }}`}
                    placeholder={props.blocked ?? gt`Message #${{ channel: props.channelName }}`}
                    value={text}
                    disabled={locked}
                    readOnly={speech.freezesEditor}
                    onChange={(event) => {
                      setText(event.target.value);
                      syncCaret(event.target);
                      setDismissedAt(null);
                    }}
                    onSelect={(event) => syncCaret(event.currentTarget)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (candidates.length > 0) {
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                          event.preventDefault();
                          const step = event.key === "ArrowDown" ? 1 : -1;
                          setHighlight((active + step + candidates.length) % candidates.length);
                          return;
                        }
                        if (event.key === "Enter" || event.key === "Tab") {
                          event.preventDefault();
                          const candidate = candidates[active];
                          if (candidate) pick(candidate);
                          return;
                        }
                        if (event.key === "Escape" && mention !== null) {
                          event.preventDefault();
                          setDismissedAt(mention.start);
                          return;
                        }
                      }
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.altKey &&
                        !event.metaKey &&
                        !event.ctrlKey
                      ) {
                        event.preventDefault();
                        if (!event.repeat) submitAfterDictation();
                      }
                    }}
                  />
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
