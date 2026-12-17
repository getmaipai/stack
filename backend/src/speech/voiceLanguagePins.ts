// PERCEPT-14: the files each extra Pocket TTS language needs, read from the ungated repository (CC BY 4.0) on 2026-12-17.
// `code` is the prefix a voice id carries to the engine; `language` is what the voice list declares. The Portuguese accent has not been
// judged by a native speaker.
export const POCKET_TTS_LANGUAGE_PINS = [
  { code: "es", language: "es", engine: "spanish", voice: "alba", files: [
    { path: "languages/spanish/model.safetensors", revision: "d29db7978e464fb90cb3359ee0c69a273b9142cc", bytes: 219029196, sha256: "68a2e5af5d411633cdbc1a5163a31faf80f4c15632b91ba5f368553a46454ef1" },
    { path: "languages/spanish/tokenizer.model", revision: "d29db7978e464fb90cb3359ee0c69a273b9142cc", bytes: 60895, sha256: "aac2b96478e3e3068712bd5c45dc196f84b7341ea72587c33a2094957f0c1b0c" },
    { path: "languages/spanish/embeddings/alba.safetensors", revision: "e81d79e8194ad4c7ce879c87a4258ef20cbf2487", bytes: 6194424, sha256: "694be334ed6dda508b125e22a6ae480036d1c99923cccd92a643a348867f3235" },
  ] },
  { code: "pt", language: "pt-BR", engine: "portuguese", voice: "alba", files: [
    { path: "languages/portuguese/model.safetensors", revision: "d29db7978e464fb90cb3359ee0c69a273b9142cc", bytes: 219029196, sha256: "169e79c70259a26044172d1134444d02228ce29bb6ea6993ecc634fc28190f80" },
    { path: "languages/portuguese/tokenizer.model", revision: "d29db7978e464fb90cb3359ee0c69a273b9142cc", bytes: 60995, sha256: "3aa51309c55f114771c156aaeb86f6fc325991364aa3c38af74aecf1cbd0fade" },
    { path: "languages/portuguese/embeddings/alba.safetensors", revision: "e81d79e8194ad4c7ce879c87a4258ef20cbf2487", bytes: 6194424, sha256: "855b277ffa0e1f1600acacdb72f4e8609af7db7bbb5236dd904d1472c27541d2" },
  ] },
] as const;
