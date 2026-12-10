import { expect, test } from "bun:test";
import { collectComponentsCatalog, renderComponentsDoc, type ComponentsCatalog } from "@/lib/componentsDoc";
import { PROFILE_TIERS } from "@/profiles";

const scripted: ComponentsCatalog = {
  roles: ["chat", "judge", "tts", "image"],
  labels: { chat: "Chat", judge: "Judge", tts: "Voice out", image: "Images" },
  shares: { judge: "chat" },
  engines: [{ id: "llama-server-b10797-macos-arm64", name: "llama-server", tag: "b10797", platform: "darwin", arch: "arm64", requiresNvidia: false, label: "llama-server", archive: { label: "x", url: "https://github.com/x", sha256: "a".repeat(64), approxBytes: 1 }, verified: true }],
  profiles: PROFILE_TIERS,
  // Declared biggest-first on purpose: the row must pick by profile and
  // size, never by array order.
  models: [{ id: "chat-big", role: "chat", repo: "org/big", license: "MIT", revision: "r2", sizing: { profile: "p64", quantization: "Q4_K_M" }, download: { url: "https://huggingface.co/y", sha256: "b".repeat(64), approx_bytes: 4 * 1_073_741_824 } }, { id: "chat-small", role: "chat", repo: "org/small", license: "MIT", revision: "r1", sizing: { profile: "p16", quantization: "Q8_0" }, download: { url: "https://huggingface.co/x", sha256: "a".repeat(64), approx_bytes: 1_073_741_824 }, measured: { footprintBytes: 2 * 1_073_741_824, contextLength: 4096, hardware: "an Apple silicon Mac, 16 GB" } }, { id: "chat-typo", role: "chat", license: "MIT", revision: "r3", sizing: { profile: "p-32" }, download: { url: "https://huggingface.co/z", sha256: "c".repeat(64), approx_bytes: 9 * 1_073_741_824 } }],
  runtimes: [],
  managed: [],
  candidates: { chat: [{ name: "mlx-serve", kind: "engine", source: "STACK-93" }], tts: [{ name: "the chosen TTS runtime", kind: "engine", source: "STACK-94" }], image: [{ name: "ComfyUI (managed)", kind: "engine", source: "STACK-13" }] },
};

function section(doc: string, label: string): string { return doc.split(`### ${label} (`)[1]!.split("\n#")[0]!; }

test("one section per role in order, one row per profile, the largest fitting pin wins", () => {
  const doc = renderComponentsDoc(scripted);
  const sections = [...doc.matchAll(/^### (.+?) \(/gm)].map((match) => match[1]);
  // The hosted browser (BROWSER-25) and the media service (MEDIA-STACK-01) are not model roles and are listed once, last.
  expect(sections).toEqual(["Chat", "Judge", "Voice out", "Images", "Hosted browser", "Media service"]);
  expect([...doc.matchAll(/^## (.+)$/gm)].map((match) => match[1])).toEqual(["Profiles", "What each profile runs", "Engines", "Features in detail", "Other tools"]);
  for (const label of ["Chat", "Judge", "Voice out", "Images"]) {
    for (const profile of ["p16", "p32", "p64", "p128"]) expect(section(doc, label)).toContain(`| ${profile} |`);
  }
  const chat = section(doc, "Chat");
  expect(chat).toContain("| p16 | always on | `chat-small` | Q8_0 | 1.00 GB | 2.00 GB (an Apple silicon Mac, 16 GB) | MIT | org/small @ r1 |");
  expect(chat).toContain("| p64 | always on | `chat-big` | Q4_K_M | 4.00 GB | not measured | MIT | org/big @ r2 |");
  // A pin whose sizing.profile is not a tier needs the largest tier, and even there the biggest real pin wins by profile before size.
  expect(chat).toContain("| p128 | always on | `chat-typo` |");
  expect(chat).not.toContain("| p32 | always on | `chat-typo` |");
  // The engine builds are listed once, under Engines, not per feature.
  expect(doc.split("## Engines")[1]!.split("\n## ")[0]!).toContain("| `llama-server-b10797-macos-arm64` | b10797 | darwin arm64 | pinned, verified |");
  expect(chat).not.toContain("llama-server-b10797");
  // The profile matrix names the model each profile starts.
  expect(doc.split("## What each profile runs")[1]!.split("\n## ")[0]!).toContain("| **Chat** (`chat`) | `chat-small`, always on |");
});

test("a shared role shows the role it shares; a role with candidates says so; a role with nothing says not yet", () => {
  const doc = renderComponentsDoc(scripted);
  expect(section(doc, "Judge")).toContain("Shares `chat`'s model and process unless bound elsewhere");
  expect(section(doc, "Images")).toContain("| p16 | not available |");
  expect(section(doc, "Voice out")).toContain("| the chosen TTS runtime |  |  | candidate (STACK-94) |");
  expect(section(doc, "Voice out")).toContain("| p16 | always on | not yet |");
  expect(section(doc, "Images")).toContain("| p128 | on demand | not yet |");
});

test("the real catalog renders the household chat and judge pins", () => {
  const doc = renderComponentsDoc(collectComponentsCatalog());
  expect([...doc.matchAll(/^### (.+?) \(/gm)]).toHaveLength(16);
  expect(doc).toContain("`qwen3-8b-instruct-q4-k-m`");
  expect(doc).toContain("`qwen3-4b-q4-k-m`");
  expect(doc.startsWith("---\ntype: reference\naudience: developer\ngenerated: true\n---")).toBe(true);
  expect(doc).toContain("<!-- GENERATED");
  expect(doc).toContain("shazam-signature (shazamio-core)");
  expect(doc).toContain("shazamio-core==2.0.0");
  expect(doc).toContain("MIT");
  // llama.cpp and oMLX are named in the engine table, with when each is used.
  expect(doc).toContain("| llama-server (llama.cpp) |");
  expect(doc).toContain("| oMLX |");
});

test("the real catalog starts Qwen4 on p128 for chat, with coding as a lane on it, and keeps the 8B on the smaller profiles", () => {
  const doc = renderComponentsDoc(collectComponentsCatalog());
  const coding = section(doc, "Coding");
  expect(coding).not.toContain("Shares `chat`");
  expect(coding).toContain("| p16 | not available |");
  expect(coding).toContain("| p32 | not available |");
  // Coding has no model of its own: it is one more lane on the chat process, so the slot is empty where the chat model does not serve coding.
  expect(coding).toContain("| p64 | on demand | not yet |");
  expect(coding).toContain("| p128 | on demand | `qwen4-35b-a3b-heretic-v2-ud-q4-k-xl` (the chat model) | UD-Q4_K_XL | 33.75 GB |");
  const chat = section(doc, "Chat");
  expect(chat).toContain("| p64 | always on | `qwen3-8b-instruct-q4-k-m` |");
  expect(chat).toContain("| p128 | always on | `qwen4-35b-a3b-heretic-v2-ud-q4-k-xl` | UD-Q4_K_XL | 33.75 GB |");
  expect(chat).toContain("`qwen4-35b-a3b-dflash2-draft` (draft, 0.74 GB");
  expect(doc.split("## What each profile runs")[1]!.split("\n## ")[0]!).toContain("`qwen4-35b-a3b-heretic-v2-ud-q4-k-xl`, on demand (a lane on the chat process)");
});
