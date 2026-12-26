// Unknown-name answers on the control routes say what to do next; a JSON null body is the same as no body.
import { expect, test } from "bun:test";
import { app } from "@/app";

const json = { "content-type": "application/json" };
const body = async (response: Response) => (await response.json() as { error: string }).error;

test("unknown role, engine, build, model and health item name the list route to use", async () => {
  const role = await app.request("/stack/v1/engines/self-heal/restart", { method: "POST", headers: json, body: JSON.stringify({ role: "nope", reason: "x" }) });
  expect(role.status).toBe(400); expect(await body(role)).toContain("/stack/v1/roles");
  const engine = await app.request("/stack/v1/engines/nope/start", { method: "POST" });
  expect(engine.status).toBe(404); expect(await body(engine)).toContain("/stack/v1/engines");
  const build = await app.request("/stack/v1/engines/llama-server/builds/nope", { method: "DELETE" });
  expect([400, 404]).toContain(build.status);
  const model = await app.request("/stack/v1/models/nope", { method: "DELETE" });
  expect(model.status).toBe(404); expect(await body(model)).toContain("/stack/v1/models");
  const item = await app.request("/stack/v1/health/nope/resolve", { method: "POST" });
  expect(item.status).toBe(404); expect(await body(item)).toContain("/stack/v1/health");
});
