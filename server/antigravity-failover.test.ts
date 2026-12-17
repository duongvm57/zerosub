import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FamilyAdapter, UsageRead } from "./adapter";
import { parseAntigravityUsage } from "./antigravity";
import type { FamilyResolver } from "./families";
import { absentPi } from "./fakes.test-support";
import { detectAntigravityLimit, detectAntigravitySignOut } from "./limits";
import type { Reopener } from "./reopen";
import { Service } from "./service";
import { MAIN_ACCOUNT_ID, StateStore, type StoredAccount } from "./state";

const MAIN = MAIN_ACCOUNT_ID.antigravity;
const WORK = "agy-work";
const AGENT = "agent-1";
const MODEL = "gemini-4-neon-high";

let root: string;
let previousHome: string | undefined;
const services: Service[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zerosub-agy-failover-"));
  previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function agyAccount(id: string, kind: "main" | "managed"): StoredAccount {
  return {
    id,
    family: "antigravity",
    label: id,
    autoLabel: false,
    kind,
    auth: "subscription",
    home: kind === "main" ? null : join(root, "zerosub", "homes", id),
    email: `${id}@example.com`,
    plan: null,
    organization: null,
    identity: `antigravity|${id}@example.com`,
    signedIn: true,
    disabled: false,
    limitedUntil: null,
    limitKind: null,
    limitedAt: null,
    modelLimits: {},
    createdAt: new Date().toISOString(),
  };
}

/** agy's `/usage` reply, one row per group and window, as `agy -p /usage --output-format json` prints it. */
function usageReply(rows: string[]): UsageRead {
  return { fetchedAt: new Date().toISOString(), windows: parseAntigravityUsage(JSON.stringify({ response: rows.join("\n") })), error: null, cached: false, resets: null };
}

/** An Antigravity adapter that reads turns with the real detectors and never runs agy. */
function antigravity(usage: () => UsageRead): FamilyAdapter {
  return {
    ...absentPi(),
    family: "antigravity",
    portable: false,
    usageSpacingMs: 0,
    available: async () => ({ ok: true, detail: null }),
    usage: async () => usage(),
    detectLimit: detectAntigravityLimit,
    detectSignOut: detectAntigravitySignOut,
  };
}

/** Paseo with one idle Antigravity agent that has a conversation, recording what ZeroSub does to it. */
function fakePaseo() {
  const agent = {
    id: AGENT, provider: "antigravity", model: MODEL, status: "idle", title: "Fix the parser", cwd: "/repo",
    lastUserMessageAt: new Date().toISOString(), labels: {}, archivedAt: null,
  };
  const created: Array<Record<string, unknown>> = [];
  const rows: Array<{ outcome: string; to: string; detail: string | null; continuedIn: { title: string } | null }> = [];
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    providers: { listModels: async () => ({ models: [{ id: MODEL, isDefault: true }] }) },
    agents: {
      create: async (request: Record<string, unknown>) => void created.push(request),
      list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (id: string = AGENT) => ({
        refresh: async () => ({ agent: id === AGENT ? agent : null }),
        send: async () => undefined,
        timeline: {
          append: async (item: { data: (typeof rows)[number] }) => void rows.push(item.data),
          refetch: async () => ({ entries: [{ item: { type: "user_message", text: "Fix the parser." } }] }),
        },
      }),
    },
  };
  return { paseo, created, rows };
}

async function setUp(usage: () => UsageRead) {
  const store = new StateStore(join(root, "zerosub", "state.json"));
  await store.update((draft) => {
    draft.accounts.push(agyAccount(MAIN, "main"), agyAccount(WORK, "managed"));
  });
  const service = new Service(
    { claude: { ...absentPi(), family: "claude" }, codex: { ...absentPi(), family: "codex" }, pi: absentPi(), antigravity: antigravity(usage) },
    store,
    { resolve: async () => ({ antigravity: "antigravity" as const }) } as unknown as FamilyResolver,
    { locate: async () => null } as unknown as Reopener,
  );
  services.push(service);
  const fake = fakePaseo();
  const endTurn = (message: string) =>
    service.onTurnEnded(
      { agent: { id: AGENT, provider: "antigravity" }, turnId: "t", outcome: { kind: "failed", error: { message } }, timeline: [] } as never,
      { paseo: fake.paseo } as never,
    );
  return { service, store, endTurn, ...fake };
}

describe("an Antigravity agent out of quota", () => {
  it("carries on in a new agent on another Antigravity account, and keeps that group's models off the exhausted one", async () => {
    const { store, endTurn, created, rows } = await setUp(() => usageReply([]));
    await endTurn("You've reached your Gemini Models quota limit. Resets in 3 hours.");

    expect(created).toHaveLength(1);
    expect(created[0]!.config).toMatchObject({ provider: `antigravity/${MODEL}` });
    expect(created[0]!.prompt).toContain(`an earlier Antigravity session that stopped because its Antigravity account (${MAIN}) reached its usage limit`);
    const state = await store.read();
    const continuation = created[0]!.agentId as string;
    expect(state.bindings[continuation]?.accountId).toBe(WORK);
    expect(rows).toEqual([expect.objectContaining({ outcome: "continued", to: WORK })]);
    // Only the Gemini group is out: the account itself stays usable for Claude and GPT models.
    const main = state.accounts.find((account) => account.id === MAIN)!;
    expect(Object.keys(main.modelLimits)).toEqual(["gemini"]);
    expect(main.limitedUntil).toBeNull();
  });

  it("stays put, and says so, when every Antigravity account is out of that group", async () => {
    const { store, endTurn, created, rows } = await setUp(() => usageReply([]));
    await store.update((draft) => {
      draft.accounts.find((account) => account.id === WORK)!.modelLimits = {
        gemini: { until: new Date(Date.now() + 3 * 60 * 60_000).toISOString(), at: new Date().toISOString(), source: "turn" },
      };
    });
    await endTurn("You've reached your Gemini Models quota limit.");

    expect(created).toHaveLength(0);
    expect(rows).toEqual([expect.objectContaining({ outcome: "stayed" })]);
  });

  it("doesn't move on an ordinary failed turn", async () => {
    const { endTurn, created, rows } = await setUp(() => usageReply([]));
    await endTurn("Tool call failed: file not found");
    expect(created).toHaveLength(0);
    expect(rows).toHaveLength(0);
  });
});

describe("Antigravity usage readings", () => {
  it("hold a group's limit while either of its windows is full, and lift it once both have room", async () => {
    const reset = new Date(Date.now() + 40 * 60_000).toISOString();
    let rows = [
      `Gemini Models\tWeekly Limit Remaining\t0%\t${reset}`,
      "Gemini Models\tFive Hour Limit Remaining\t100%\t",
      "Claude and GPT models\tWeekly Limit Remaining\t50%\t",
      "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
    ];
    const { service, store } = await setUp(() => usageReply(rows));
    const limits = async () => (await store.read()).accounts.find((account) => account.id === MAIN)!.modelLimits;

    await service.refreshUsage(MAIN, true);
    // The empty 5-hour window of the same group doesn't lift what the full weekly one set.
    expect(await limits()).toEqual({ gemini: expect.objectContaining({ until: reset, source: "reading" }) });

    rows = rows.map((row) => row.replace("\t0%\t", "\t60%\t"));
    await service.refreshUsage(MAIN, true);
    expect(await limits()).toEqual({});
  });
});
