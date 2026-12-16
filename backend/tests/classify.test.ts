// CLASSIFY-ROUTE-01: POST /v1/classify asks the chat role for one label of a
// fixed set. A scripted engine answers; no model runs.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { app } from "@/app";
import { __resetEventsForTests } from "@/lib/events";
import { __resetHealthForTests } from "@/lib/health";
import { __resetGovernorForTests } from "@/lib/governor";
import { clearModelsForTests, upsertModel } from "@/lib/modelStore";
import { EngineUnavailableError, resetSupervisorForTests, scriptedProcess, setMachineTier, setSupervisorFactoryForTests } from "@/lib/supervisor";
import { __resetSettingsForTests } from "@/settings";

const verified = { source: "catalog" as const, provenance: {}, revision: "r", sha256: "a".repeat(64), licence: "Apache-2.0", verifiedAt: new Date().toISOString(), modelPath: "/tmp/never-opened/chat" };
const SECRET = "Zebra-4417 pickup moved to Thursday";
let seen: { path: string; body: Record<string, unknown> }[] = [];
let answer: () => { status: number; body: unknown };
const completion = (content: string) => ({ status: 200, body: { choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] } });

beforeEach(() => {
  seen = [];
  answer = () => completion('{"label":"alert"}');
  __resetEventsForTests(); __resetHealthForTests(); __resetGovernorForTests(); __resetSettingsForTests(); clearModelsForTests();
  setMachineTier("p128");
  upsertModel({ id: "chat-a", roles: ["chat"], ...verified, sizeBytes: 1_000_000 });
  setSupervisorFactoryForTests(async (role) => {
    const base = scriptedProcess(role);
    return scriptedProcess(role, { client: { ...base.client, async request(path, body) { seen.push({ path, body }); return answer(); } } });
  });
});
afterEach(() => { setMachineTier(null); setSupervisorFactoryForTests(null); resetSupervisorForTests(); clearModelsForTests(); __resetGovernorForTests(); __resetSettingsForTests(); });

const post = (body: unknown) => app.request("/v1/classify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ask = () => post({ set: "mail_worth", text: SECRET });

for (const label of ["alert", "digest", "silent"]) {
  test(`answers ${label} from a constrained chat request`, async () => {
    answer = () => completion(JSON.stringify({ label }));
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ label });
    const sent = seen.find((s) => JSON.stringify(s.body).includes(SECRET))!;
    expect(sent.path).toBe("/v1/chat/completions");
    expect(JSON.stringify(sent.body.response_format)).toContain('"enum":["alert","digest","silent"]');
  });
}

for (const [name, content] of [["another word", '{"label":"urgent"}'], ["not JSON", "alert"], ["empty", ""]] as const) {
  test(`${name} from the model is an error with no label`, async () => {
    answer = () => completion(content);
    const res = await ask();
    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("bad_label");
    expect(body.label).toBeUndefined();
  });
}

test("an engine error status is an error with no label", async () => {
  answer = () => ({ status: 400, body: { error: SECRET } });
  const res = await ask();
  expect(res.status).toBe(502);
  expect(JSON.stringify(await res.json())).not.toContain(SECRET);
});

test("an unavailable engine is a 503", async () => {
  answer = () => { throw new EngineUnavailableError("down"); };
  expect((await ask()).status).toBe(503);
});

test("an unknown set or empty text is refused before the model", async () => {
  expect((await post({ set: "other", text: "x" })).status).toBe(400);
  expect((await post({ set: "mail_worth", text: "" })).status).toBe(400);
  expect(seen.length).toBe(0);
});

test("the message never reaches the logs", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => spyOn(console, m));
  try {
    answer = () => completion(SECRET);
    await ask();
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain("Zebra-4417");
  } finally { for (const spy of spies) spy.mockRestore(); }
});
