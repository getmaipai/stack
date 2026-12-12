// ENGINE-SWAP-DRAIN-01 (2026-12-12): on the hub, PUT /stack/v1/engines/splash/current (the retired coding build,
// not running) stopped chat, because coding rides chat's process there and the route drained "coding". A switch may
// stop only the process that runs that build, and whatever it stops is started again.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readlinkSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app } from "@/app";
import { engineDir } from "@/lib/engineInstall";
import { ENGINE_READY_MARKER, SPLASH_CHAT_PIN } from "@/lib/engineCatalog";
import { engineCurrentPath, engineTagRoot } from "@/lib/store/layout";
import { clearModelsForTests, getModel, upsertModel } from "@/lib/modelStore";
import { STACK_CHAT_QWEN4_HERETIC_DRAFT, STACK_CHAT_QWEN4_HERETIC_MODEL } from "@/lib/modelCatalog";
import { splashRoot } from "@/lib/splashStore";
import { __setAppleChipForTests } from "@/lib/hardware";
import { chatEngine, getProcess, getRoleStatus, resetSupervisorForTests, scriptedProcess, setCodingMachineFacts, setMachineTier, setSupervisorFactoryForTests, type RoleProcess } from "@/lib/supervisor";
import { __resetSettingsForTests, updateSettings } from "@/settings";

const ENGINES = ["splash", "splash-chat"];
const TAGS = ["b901", "b902"];
let started: RoleProcess[] = [];
/** Which starts the factory refuses, by their number (1 is the first). */
let refuse = new Set<number>();
let starts = 0;
/** The build each role's scripted process reports: what the launch plan would name. */
let launches: Record<string, string> = {};

function install(name: string, tag: string): void { mkdirSync(engineTagRoot(name, tag), { recursive: true }); writeFileSync(join(engineTagRoot(name, tag), ENGINE_READY_MARKER), "now"); }
/** A pinned model as installed: sparse files of the right size under the Splash root. */
function installModel(pin: typeof STACK_CHAT_QWEN4_HERETIC_MODEL | typeof STACK_CHAT_QWEN4_HERETIC_DRAFT): void {
  const modelPath = join(splashRoot(), "fixture", pin.id);
  const sparse = (path: string, bytes: number) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ""); truncateSync(path, bytes); };
  if (pin.download?.files) for (const file of pin.download.files) sparse(join(modelPath, file.path), file.bytes);
  else sparse(modelPath, pin.download!.approx_bytes);
  upsertModel({ id: pin.id, roles: [pin.role], source: "catalog", provenance: { repo: pin.repo }, revision: pin.revision!, sha256: pin.download!.sha256, licence: "Apache-2.0", verifiedAt: new Date().toISOString(), sizeBytes: pin.download!.approx_bytes, modelPath, engineRequirements: { engine: pin.engine, launch: pin.launch, sampling: pin.sampling } });
}
const put = (name: string, tag: string) => app.request(`/stack/v1/engines/${name}/current`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag }) });

beforeEach(async () => {
  __resetSettingsForTests(); clearModelsForTests();
  started = []; refuse = new Set(); starts = 0; launches = { chat: "splash-chat", coding: "splash" };
  setSupervisorFactoryForTests(async (role) => {
    if (refuse.has(++starts)) throw new Error("the new build did not start");
    const process = scriptedProcess(role, { engine: launches[role] ?? null });
    started.push(process);
    return process;
  });
  setMachineTier("p128");
  setCodingMachineFacts({ platform: "darwin", arch: "arm64", chipGeneration: 3, chipName: "Apple M3", memoryGb: 128, osVersion: "26.4" });
  __setAppleChipForTests({ generation: 3, name: "Apple M3" });
  mkdirSync(engineDir(SPLASH_CHAT_PIN), { recursive: true });
  writeFileSync(join(engineDir(SPLASH_CHAT_PIN), ENGINE_READY_MARKER), "now");
  for (const name of ENGINES) for (const tag of TAGS) install(name, tag);
  updateSettings({ "stack.engines.chat.engine": "splash" });
});
afterEach(() => {
  setSupervisorFactoryForTests(null); resetSupervisorForTests(); clearModelsForTests(); __resetSettingsForTests();
  setMachineTier(null); setCodingMachineFacts(null); __setAppleChipForTests(null);
  for (const name of ENGINES) rmSync(join(engineTagRoot(name, "b901"), ".."), { recursive: true, force: true });
  rmSync(splashRoot(), { recursive: true, force: true });
});

/** The hub's setup: the chat model serves coding, so coding has no process of its own. */
const ridingChat = () => { installModel(STACK_CHAT_QWEN4_HERETIC_MODEL); installModel(STACK_CHAT_QWEN4_HERETIC_DRAFT); updateSettings({ "stack.engines.chat.model": STACK_CHAT_QWEN4_HERETIC_MODEL.id }); };
/** The same chat on Splash without serving coding: coding gets a process of its own. */
const ownCoding = () => {
  ridingChat();
  const { servesCoding: _, ...launch } = STACK_CHAT_QWEN4_HERETIC_MODEL.launch as Record<string, unknown>;
  upsertModel({ ...getModel(STACK_CHAT_QWEN4_HERETIC_MODEL.id)!, engineRequirements: { engine: STACK_CHAT_QWEN4_HERETIC_MODEL.engine, launch } } as never);
};

test.if(process.platform === "darwin")("switching the idle coding build leaves the chat process that serves coding alone", async () => {
  ridingChat();
  expect(chatEngine()).toBe("splash");
  const chat = await getProcess("chat");
  expect((await put("splash", "b902")).status).toBe(200);
  expect(readlinkSync(engineCurrentPath("splash"))).toBe("b902");
  expect(chat.retired).toBe(false);
  expect(getRoleStatus("chat").state).toBe("ready");
  expect(started).toHaveLength(1);
});

test("switching a chat build the chat role is not running leaves chat alone", async () => {
  ownCoding();
  updateSettings({ "stack.engines.chat.engine": "llama-server" });
  launches.chat = "llama-server";
  const chat = await getProcess("chat");
  expect((await put("splash-chat", "b902")).status).toBe(200);
  expect(chat.retired).toBe(false);
  expect(started).toHaveLength(1);
});

test("switching the running chat build drains it and starts it again", async () => {
  ownCoding();
  const chat = await getProcess("chat");
  expect((await put("splash-chat", "b902")).status).toBe(200);
  expect(chat.retired).toBe(true);
  expect(started).toHaveLength(2);
  expect(getRoleStatus("chat").state).toBe("ready");
});

test("a chat build that does not start is relinked and chat starts again on the previous one", async () => {
  ownCoding();
  expect((await put("splash-chat", "b901")).status).toBe(200);
  await getProcess("chat");
  refuse.add(starts + 1);
  expect((await put("splash-chat", "b902")).status).toBe(400);
  expect(readlinkSync(engineCurrentPath("splash-chat"))).toBe("b901");
  expect(getRoleStatus("chat").state).toBe("ready");
});

test("a running coding process is drained without being left stopped: the next request starts it", async () => {
  ownCoding();
  const coding = await getProcess("coding");
  expect((await put("splash", "b902")).status).toBe(200);
  expect(coding.retired).toBe(true);
  expect(getRoleStatus("coding").state).not.toBe("stopped");
  expect((await getProcess("coding")).retired).toBe(false);
});

test("a rollback of a build nothing runs stops nothing", async () => {
  ridingChat();
  const chat = await getProcess("chat");
  const reply = await app.request("/stack/v1/updates/engines/splash/rollback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag: "b901" }) });
  expect(reply.status).toBe(200);
  expect(chat.retired).toBe(false);
});
