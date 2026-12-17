/**
 * Opt-in handoff that reloads a Codex conversation on another ChatGPT sign-in, in any workspace.
 * Whether the other account can read the thread's encrypted reasoning is learned from its first
 * turn: a failed resume puts the agent back and opens a new tab (see `encryptedResumeFailure`).
 */

import type { AgentTimelineItem } from "./adapter";
import { isTurnPrompt } from "./handoff";

/** A ChatGPT sign-in (`chatgpt|<workspace>|<email>`, or `chatgpt-email|…` when the workspace is unknown), not an API key. */
const CHATGPT_SIGN_IN = /^chatgpt(?:-email)?\|/;
const WORKSPACE_CREDITS = /^Your workspace is out of credits\b/i;
const RESUME_FAILURE =
  /invalid_encrypted_content|organization[_ ]id mismatch|unable to decrypt|could not decrypt|can(?:no|')t decrypt|decryption failed|failed to decrypt|failed to verify (?:the )?encrypted|Native account resume selected a different thread or provider|Native resume selected a different provider/i;

export type CodexHandoff = "same-agent" | "new-tab";

export function chatgptSignIns(left: string | null | undefined, right: string | null | undefined): boolean {
  return CHATGPT_SIGN_IN.test(left ?? "") && CHATGPT_SIGN_IN.test(right ?? "");
}

export function workspaceOutOfCredits(message: string): boolean {
  return WORKSPACE_CREDITS.test(message.trim());
}

/**
 * Same-agent only when the option is on, both accounts are ChatGPT sign-ins (an Azure key can't
 * read the thread), the destination home really shares `sessions/`, and the limit is not the
 * workspace credit pool. Anything else keeps today's new tab.
 */
export function codexHandoffMode(input: {
  enabled: boolean;
  chatgptSignIns: boolean;
  sessionsShared: boolean;
  limitMessage: string;
}): CodexHandoff {
  if (!input.enabled || !input.chatgptSignIns || !input.sessionsShared) return "new-tab";
  if (workspaceOutOfCredits(input.limitMessage)) return "new-tab";
  return "same-agent";
}

/** Text Codex or a native resume shows when the other account cannot read this thread. */
export function encryptedResumeFailure(text: string): boolean {
  return RESUME_FAILURE.test(text);
}

/**
 * The failure notices of one turn, not its ordinary replies. Paseo 0.12 and earlier send the whole
 * conversation, so like `notices` in limits.ts the timeline is read back to this turn's prompt, and
 * a turn that failed before it started has only its failure.
 */
export function turnFailedText(event: {
  outcome: { kind: string; error?: { message?: string } | null };
  timeline?: readonly AgentTimelineItem[];
  turnId?: string | null;
}): string {
  const parts: string[] = [];
  if (event.outcome.kind === "failed" && event.outcome.error?.message) parts.push(event.outcome.error.message);
  const timeline = event.turnId === null ? [] : (event.timeline ?? []);
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (!item) continue;
    if (isTurnPrompt(item)) break;
    if (item.type === "error" && item.message) parts.push(item.message);
    else if (item.type === "assistant_message" && item.text && /^\[System Error\]/.test(item.text)) parts.push(item.text);
  }
  return parts.join("\n");
}
