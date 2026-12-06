// The voice inventory (STACK-101a): one row per voice the tts role can
// render, with its metadata declared, never guessed. Presets come from
// the engine's preset table; community and cloned voices come from a
// manifest the Stack has fetched, if one exists.
import { existsSync } from "@/lib/fs";
import { join } from "node:path";
import { hfBlobsRoot } from "@/lib/store/layout";
import { POCKET_TTS_PRESET_VOICES, POCKET_TTS_VOICES_REVISION, presetVoiceModel, voiceLicence } from "@/speech/voices";
import { POCKET_TTS_UNGATED_REPO } from "@/speech/pocketTts";
import { ttsEngineInEffect, ttsEngineInstalled } from "@/lib/supervisor";
import { STACK_TTS_CHATTERBOX_MODEL, STACK_TTS_VOXCPM2_MODELS } from "@/lib/modelCatalog";
import { isVoxcpm2Engine, TTS_ENGINES, type TtsEngineId } from "@/speech/ttsEngines";
import { listStarterVoices } from "@/speech/starterVoices";
import type { Voice } from "@/wire/voice";

export const CHATTERBOX_DEFAULT_VOICE_ID = "chatterbox-turbo-voice-default";

/** A voice the engine speaks with no preset file to pin: Chatterbox's and VoxCPM2's one built-in voice. Only Pocket presets are named, pinned files (VOICE-VOXCPM2-01: previewing the VoxCPM2 default was refused as an unknown Pocket preset). */
export const isBuiltInVoice = (voice: Pick<Voice, "engine">): boolean => voice.engine !== TTS_ENGINES.pocket.catalogEngine;

/** Declared by the preset's own given name; a preset not listed here says "unknown" rather than a guess. */
export const PRESET_GENDER: Record<string, { gender: Voice["gender"] }> = {
  alba: { gender: "female" }, anna: { gender: "female" }, azelma: { gender: "female" }, bill_boerst: { gender: "male" }, charles: { gender: "male" }, cosette: { gender: "female" }, eponine: { gender: "female" },
  estelle: { gender: "female" }, eve: { gender: "female" }, fantine: { gender: "female" }, george: { gender: "male" }, giovanni: { gender: "male" }, jane: { gender: "female" },
};

/** The four presets that are volunteer readers' recordings, not studio voices. */
export const RECORDING_PRESETS = new Set(["bill_boerst", "caro_davy", "peter_yearsley", "stuart_bell"]);

function presetName(name: string): string {
  return name.split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function presetOnDisk(name: string): boolean {
  const pin = POCKET_TTS_PRESET_VOICES[name]!;
  return existsSync(join(hfBlobsRoot(POCKET_TTS_UNGATED_REPO), pin.sha256));
}

/** The voice list for the engine in effect: Pocket TTS's presets, or the
 * MLX engine's one built-in voice (reference-clip voices come with the
 * cloning slice). Each entry carries the engine's tag capability. */
export function listVoices(engine: TtsEngineId = ttsEngineInEffect()): Voice[] {
  if (engine === "chatterbox-turbo") {
    const definition = TTS_ENGINES[engine];
    const pin = STACK_TTS_CHATTERBOX_MODEL;
    return [{
      id: CHATTERBOX_DEFAULT_VOICE_ID, name: "Chatterbox default", description: "unknown", language: "en", country: "unknown", gender: "unknown", audience: "everyone", group: "standard", source: "preset",
      onDisk: ttsEngineInstalled(engine), licence: pin.license ?? null, revision: pin.revision ?? "unknown",
      engine: definition.catalogEngine, tts: { engine: definition.catalogEngine, tags: [...definition.tags] },
    }];
  }
  if (isVoxcpm2Engine(engine)) {
    // VOICE-VOXCPM2-01: the VoxCPM2 engine speaks one built-in voice and copies any clip, like Chatterbox Turbo; Home reads the engine name to offer clip voices.
    const definition = TTS_ENGINES[engine];
    const pin = STACK_TTS_VOXCPM2_MODELS.find((model) => model.engine === engine);
    return [{
      id: `${engine}-voice-default`, name: "VoxCPM2 default", description: "unknown", language: "en", country: "unknown", gender: "unknown", audience: "everyone", group: "standard", source: "preset",
      onDisk: ttsEngineInstalled(engine), licence: pin?.license ?? null, revision: pin?.revision ?? "unknown",
      engine: definition.catalogEngine, tts: { engine: definition.catalogEngine, tags: [...definition.tags] },
    }, ...listStarterVoices(undefined, engine)];
  }
  const voices: Voice[] = [];
  for (const name of Object.keys(POCKET_TTS_PRESET_VOICES)) {
    const model = presetVoiceModel(name);
    const path = model.download?.hub_file ?? "";
    const repo = model.repo ?? POCKET_TTS_UNGATED_REPO;
    voices.push({
      id: model.id,
      name: presetName(name),
      description: "A built-in English voice",
      language: "en",
      country: "unknown",
      gender: PRESET_GENDER[name]?.gender ?? "unknown",
      audience: "everyone",
      group: RECORDING_PRESETS.has(name) ? "recordings" : "standard",
      source: "preset",
      onDisk: presetOnDisk(name),
      licence: voiceLicence(repo, path, model.license ?? null),
      revision: model.revision ?? POCKET_TTS_VOICES_REVISION,
      engine: TTS_ENGINES.pocket.catalogEngine,
      tts: { engine: TTS_ENGINES.pocket.catalogEngine, tags: [...TTS_ENGINES.pocket.tags] },
    });
  }
  return voices;
}
