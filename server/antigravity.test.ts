import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAdapter, AntigravityLogin, antigravityEmail, parseAntigravityUsage } from "./antigravity";
import { familiesFromConfig } from "./families";
import { antigravityScope, detectAntigravityLimit, detectAntigravitySignOut } from "./limits";
import type { TurnEvent } from "./adapter";

describe("Antigravity accounts", () => {
  it("routes the built-in provider and leaves independently configured homes and keys alone", () => {
    expect(familiesFromConfig({}).antigravity).toBe("antigravity");
    const families = familiesFromConfig({
      work: { extends: "antigravity" },
      separate: { extends: "antigravity", command: ["agy", "acp", "--gemini-dir", "/other"] },
      key: { extends: "antigravity", env: { GEMINI_API_KEY: "fixture" } },
    });
    expect(families).toMatchObject({ antigravity: "antigravity", work: "antigravity" });
    expect(families).not.toHaveProperty("separate");
    expect(families).not.toHaveProperty("key");
    expect(familiesFromConfig({ antigravity: { env: { HOME: "/other" } } }).antigravity).toBeUndefined();
    expect(familiesFromConfig({ antigravity: { command: ["agy", "acp", "--app-data-dir=/other"] } }).antigravity).toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("keeps the CLI environment and isolates the added sign-in", async () => {
    const adapter = new AntigravityAdapter();
    expect(await adapter.env(null)).toEqual({});
    expect(await adapter.env("/isolated")).toMatchObject({
      HOME: "/isolated", SSH_CONNECTION: "paseo", GEMINI_API_KEY: "", GOOGLE_APPLICATION_CREDENTIALS: "",
    });
  });

  it.skipIf(process.platform !== "linux")("passes the pasted code to the official login process", async () => {
    const home = await mkdtemp(join(tmpdir(), "zerosub-agy-login-"));
    const command = join(home, "agy");
    await writeFile(command, '#!/bin/sh\nprintf "https://accounts.google.com/sign-in\\n"\nread -r code\n[ "$code" = "test-code" ]\n', { mode: 0o700 });
    const login = new AntigravityLogin(command, { ...process.env, HOME: home });
    try {
      await vi.waitFor(() => expect(login.progress).toMatchObject({ step: "waiting", codeUrl: "https://accounts.google.com/sign-in" }));
      await expect(login.submitCode("first\nsecond")).rejects.toThrow("single authorization code");
      await login.submitCode("test-code");
      await expect(login.finished).resolves.toMatchObject({ ok: true });
    } finally {
      login.cancel();
      await login.finished;
      await rm(home, { recursive: true });
    }
  });

  it("matches personal Google identities without retaining credential fields", () => {
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":" Example@Google.com ","token":{}}')).toBe("example@google.com");
    expect(antigravityEmail('{"auth_method":"enterprise","id_token_email":"example@google.com"}')).toBeNull();
    expect(antigravityEmail('{"auth_method":"consumer","id_token_email":"invalid"}')).toBeNull();
    expect(antigravityEmail("malformed JSON")).toBeNull();
  });

  it("shows quota buckets as usage and ignores disabled and malformed windows", () => {
    expect(parseAntigravityUsage(JSON.stringify({ response: [
      "Gemini Models\tWeekly Limit Remaining\t25%\t2026-11-30T19:58:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t99.5%\t",
      "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
      "invalid",
      "Other\tWeekly Limit Remaining\t101%",
    ].join("\n") }))).toEqual([
      { id: "agy-gemini-models-weekly", label: "Weekly · Gemini Models", usedPercent: 75, resetsAt: "2026-11-30T19:58:00.000Z", scope: "gemini" },
      { id: "agy-claude-and-gpt-models-5-hour", label: "5-hour · Claude and GPT models", usedPercent: 0.5, resetsAt: null, scope: "claude|gpt" },
    ]);
    expect(parseAntigravityUsage("<error>")).toEqual([]);
  });
});

describe("Antigravity limit notices", () => {
  const failed = (message: string, timeline: TurnEvent["timeline"] = []): TurnEvent =>
    ({ turnId: "t", outcome: { kind: "failed", error: { message } }, timeline }) as never;
  const replied = (text: string): TurnEvent =>
    ({ turnId: "t", outcome: { kind: "completed" }, timeline: [{ type: "user_message", text: "go" }, { type: "assistant_message", text }] }) as never;

  it("scopes a model group's quota to that group's models", () => {
    expect(detectAntigravityLimit(failed("You've reached your Gemini Models quota limit. Resets in 2 hours."))).toEqual({
      kind: "window", resetsAt: null, scope: "gemini", message: "You've reached your Gemini Models quota limit. Resets in 2 hours.",
    });
    expect(detectAntigravityLimit(failed("ACP error: You’ve reached your Claude and GPT models quota limit.")))
      .toMatchObject({ kind: "window", scope: "claude|gpt" });
  });

  it("takes an unnamed quota for the whole account, and an empty prepaid balance for a budget", () => {
    expect(detectAntigravityLimit(failed("You've reached your quota limit. Resets tomorrow."))).toMatchObject({ kind: "window", scope: null });
    expect(detectAntigravityLimit(failed("You have exhausted your quota on this model."))).toMatchObject({ kind: "window", scope: null });
    expect(detectAntigravityLimit(failed("Your organization's prepaid balance is insufficient. Contact your administrator.")))
      .toMatchObject({ kind: "budget" });
  });

  it("reads a reply only where the notice starts a line, so prose quoting it doesn't count", () => {
    expect(detectAntigravityLimit(replied("You've reached your Gemini Models quota limit."))).toMatchObject({ scope: "gemini" });
    expect(detectAntigravityLimit(replied("The CLI prints \"You've reached your Gemini Models quota limit.\" when it's out."))).toBeNull();
    expect(detectAntigravityLimit(failed("Tool call failed: rate limited by GitHub"))).toBeNull();
  });

  it("reads a sign-out only from a failed turn", () => {
    expect(detectAntigravitySignOut(failed("error getting token source: You are not logged into Antigravity."))).toBe(
      "error getting token source: You are not logged into Antigravity.",
    );
    expect(detectAntigravitySignOut(replied("Please sign in to GitHub first."))).toBeNull();
  });

  it("names a group by its vendors", () => {
    expect(antigravityScope("Gemini Models")).toBe("gemini");
    expect(antigravityScope("Claude and GPT models")).toBe("claude|gpt");
    expect(antigravityScope("Gemini 4 Neon")).toBe("gemini");
    expect(antigravityScope("models")).toBeNull();
  });
});
