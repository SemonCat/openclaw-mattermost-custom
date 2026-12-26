// Mattermost helper module supports normalize behavior.
import {
  normalizeMessagePresentation,
  renderMessagePresentationFallbackText,
  resolveMessagePresentationControlValue,
  type MessagePresentationButton,
} from "openclaw/plugin-sdk/interactive-runtime";
import {
  resolveAskUserQuestionOptionIndex,
  resolveAskUserQuestionOptionIndices,
} from "openclaw/plugin-sdk/reply-payload";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

const MATTERMOST_QUESTION_CONTEXT_KEY = "oc_question";

export type MattermostQuestionSelection = { questionId: string; optionIndex: number };

type MattermostPresentationButton = {
  id: string;
  text: string;
  callback_data?: string;
  context: Record<string, unknown>;
  style?: MessagePresentationButton["style"];
  type?: "select";
  options?: Array<{ text: string; value: string; context: Record<string, unknown> }>;
};

export function questionOtherButton(questionId: string): MattermostPresentationButton {
  return {
    id: "ocquestionform",
    text: "Other…",
    context: { oc_question_form: 1, question_id: questionId, other_only: true },
  };
}

export function questionMenu(
  questionId: string,
  choices: Array<{ label: string; index: number }>,
): MattermostPresentationButton | undefined {
  if (choices.length < 2 || choices.length > 25 ||
    choices.some(({ label }) => !label.trim() || label.length > 100) ||
    new Set(choices.map(({ index }) => index)).size !== choices.length) {
    return undefined;
  }
  return {
    id: "ocquestionselect",
    type: "select",
    text: "Choose one",
    context: {},
    options: choices.map(({ label, index }) => ({
      text: label, value: `v${index}`,
      context: { oc_question: true, question_id: questionId, option_index: index },
    })),
  };
}

export function parseMattermostQuestionContext(
  context: Record<string, unknown>,
): MattermostQuestionSelection | null {
  if (context[MATTERMOST_QUESTION_CONTEXT_KEY] !== true) {
    return null;
  }
  const questionId = context.question_id;
  const optionIndex = context.option_index;
  if (typeof questionId !== "string" || !questionId || typeof optionIndex !== "number") {
    return null;
  }
  return Number.isInteger(optionIndex) && optionIndex >= 0 ? { questionId, optionIndex } : null;
}

export function resolveMattermostPresentation(params: {
  text?: string;
  presentation?: unknown;
  presentationTextMode?: "fallback";
  channelData?: Record<string, unknown>;
}) {
  const presentation = normalizeMessagePresentation(params.presentation);
  const text =
    !presentation || (params.presentationTextMode === "fallback" && params.text !== undefined)
      ? (params.text ?? "")
      : renderMessagePresentationFallbackText({ text: params.text, presentation });
  const questionOptionIndices = resolveAskUserQuestionOptionIndices({
    channelData: params.channelData,
  });
  let offerOther = false;
  const buttons = presentation
    ? presentation.blocks
        .filter((block) => block.type === "buttons")
        .map((block) =>
          block.buttons.flatMap((button, buttonIndex): MattermostPresentationButton[] => {
            // Mattermost has no portable disabled action. The SDK fallback keeps
            // its label; never mint callback/question authority for this control.
            if (button.disabled) return [];
            const action = button.action;
            if (action?.type === "question") {
              if ("intent" in action) {
                if (action.intent === "custom-input" && questionOptionIndices?.has(action.questionId)) {
                  offerOther = true;
                }
                return [];
              }
              const optionIndex = resolveAskUserQuestionOptionIndex({
                questionOptionIndices,
                questionId: action.questionId,
                optionValue: action.optionValue,
              });
              return optionIndex === undefined
                ? []
                : [
                    {
                      id: `question-${optionIndex}`,
                      text: button.label,
                      context: {
                        [MATTERMOST_QUESTION_CONTEXT_KEY]: true,
                        question_id: action.questionId,
                        option_index: optionIndex,
                      },
                      style: button.style,
                    },
                  ];
            }
            if (action) {
              const mattermost = params.channelData?.mattermost as Record<string, unknown> | undefined;
              if (action.type === "callback" && mattermost?.typedCallbackOwner === "agent") {
                return [{
                  id: `callback-${buttonIndex}`,
                  text: button.label,
                  context: { oc_callback: 1, callback_data: action.value },
                  style: button.style,
                }];
              }
              return [];
            }
            const value = resolveMessagePresentationControlValue(button);
            return value
              ? [
                  {
                    id: value,
                    text: button.label,
                    callback_data: value,
                    context: { callback_data: value },
                    style: button.style,
                  },
                ]
              : [];
          }),
        )
        .filter((row) => row.length > 0)
    : [];
  const questionId = questionOptionIndices?.keys().next().value;
  if (questionId && buttons.length === 1) {
    const row = buttons[0]!;
    const choices = row.flatMap(({ text, context }) => {
      const option = parseMattermostQuestionContext(context);
      return option?.questionId === questionId ? [{ label: text, index: option.optionIndex }] : [];
    });
    // Keep short choices one tap away. Long labels crowd the mobile action row.
    if (choices.length === row.length && choices.some(({ label }) => Array.from(label).length > 32)) {
      const menu = questionMenu(questionId, choices);
      if (menu) buttons[0] = [menu];
    }
  }
  for (const [blockIndex, block] of (presentation?.blocks ?? []).entries()) {
    if (block.type !== "select" || block.options.length > 25) continue;
    const options = block.options.map(option => {
      // Typed command/plugin callbacks need their own routing contract; menus are values only.
      if (option.action) return null;
      const value = resolveMessagePresentationControlValue(option);
      if (!value || value.length > 200 || option.label.length > 100 || /[\x00-\x1f\x7f]/.test(value)) return null;
      const optionIndex = questionId === undefined ? undefined : resolveAskUserQuestionOptionIndex({ questionOptionIndices, questionId, optionValue: value });
      if (questionId !== undefined && optionIndex === undefined) return null;
      return {
        text: option.label, value, context: questionId !== undefined
          ? { [MATTERMOST_QUESTION_CONTEXT_KEY]: true, question_id: questionId, option_index: optionIndex }
          : { callback_data: value }
      };
    });
    if (options.length === 0 || options.some(option => option === null)) continue;
    const choices = options.filter(option => option !== null);
    if (new Set(choices.map(option => option.value)).size !== choices.length) continue;
    buttons.push([{
      id: `select${blockIndex}`, type: "select", text: (block.placeholder || "Choose one").slice(0, 100),
      context: {}, options: choices,
    }]);
  }
  if (offerOther && questionId) {
    const row = buttons.findLast(items => items.some(item =>
      item.context.question_id === questionId ||
      item.options?.some(option => option.context.question_id === questionId),
    ));
    row?.push(questionOtherButton(questionId));
  }
  return { text, buttons };
}

export function normalizeMattermostMessagingTarget(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const lower = normalizeLowercaseStringOrEmpty(trimmed);
  if (lower.startsWith("channel:")) {
    const id = trimmed.slice("channel:".length).trim();
    return id ? `channel:${id}` : undefined;
  }
  if (lower.startsWith("group:")) {
    const id = trimmed.slice("group:".length).trim();
    return id ? `channel:${id}` : undefined;
  }
  if (lower.startsWith("user:")) {
    const id = trimmed.slice("user:".length).trim();
    return id ? `user:${id}` : undefined;
  }
  if (lower.startsWith("mattermost:")) {
    const id = trimmed.slice("mattermost:".length).trim();
    return id ? `user:${id}` : undefined;
  }
  if (trimmed.startsWith("@")) {
    const id = trimmed.slice(1).trim();
    return id ? `@${id}` : undefined;
  }
  if (trimmed.startsWith("#")) {
    // Strip # prefix and fall through to directory lookup (same as bare names).
    // The core's resolveMessagingTarget will use the directory adapter to
    // resolve the channel name to its Mattermost ID.
    return undefined;
  }
  // Bare name without prefix — return undefined to allow directory lookup
  return undefined;
}

/** Local paths must upload successfully instead of degrading to caption-only sends. */
export function requiresMattermostMediaUpload(mediaUrl: string | undefined): boolean {
  const trimmed = mediaUrl?.trim();
  return Boolean(trimmed && !/^https?:\/\//i.test(trimmed));
}

export function looksLikeMattermostTargetId(raw: string, _normalized?: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  if (/^(user|channel|group|mattermost):/i.test(trimmed)) {
    return true;
  }
  if (trimmed.startsWith("@")) {
    return true;
  }
  // Mattermost IDs: 26-char alnum, or DM channels like "abc123__xyz789" (53 chars)
  return /^[a-z0-9]{26}$/i.test(trimmed) || /^[a-z0-9]{26}__[a-z0-9]{26}$/i.test(trimmed);
}
