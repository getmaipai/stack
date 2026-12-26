// An unexpected throw inside a wire route is a 500 that says what to do, never the 400 "Unknown role or model."
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { app } from "@/app";
import * as supervisor from "@/lib/supervisor";
import { setMachineTier, resetSupervisorForTests, setSupervisorFactoryForTests, scriptedProcess } from "@/lib/supervisor";
import { clearModelsForTests, upsertModel } from "@/lib/modelStore";
import { __resetGovernorForTests } from "@/lib/governor";

const verified = { source: "catalog" as const, provenance: {}, revision: "r", sha256: "a".repeat(64), licence: "Apache-2.0", verifiedAt: new Date().toISOString(), modelPath: "/tmp/never-opened/chat.gguf" };
const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
beforeEach(() => {
  clearModelsForTests(); __resetGovernorForTests(); setMachineTier("p128");
  upsertModel({ id: "chat-a", roles: ["chat"], ...verified, sizeBytes: 1_000_000 });
  setSupervisorFactoryForTests(async (role) => scriptedProcess(role));
});
afterEach(() => { setMachineTier(null); setSupervisorFactoryForTests(null); resetSupervisorForTests(); clearModelsForTests(); __resetGovernorForTests(); });

test("a non-typed throw in the chat wire is a 500 with a next step and is logged", async () => {
  const spy = spyOn(supervisor, "requestRole").mockImplementation(async () => { throw new TypeError("boom"); });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await post("/v1/chat/completions", { model: "chat", messages: [{ role: "user", content: "hi" }] });
    expect(response.status).toBe(500);
    const body = await response.json() as { error: string };
    expect(body.error).toContain("Try again");
    expect(body.error).not.toContain("Unknown role");
    expect(logged).toHaveBeenCalled();
  } finally { spy.mockRestore(); logged.mockRestore(); }
});

test("an unknown model is still a 400 with the role list", async () => {
  const response = await post("/v1/chat/completions", { model: "nope", messages: [] });
  expect(response.status).toBe(400);
  expect(((await response.json()) as { roles: string[] }).roles.length).toBeGreaterThan(0);
});
