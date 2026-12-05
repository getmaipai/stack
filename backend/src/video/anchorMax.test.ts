import { describe, expect, it } from "bun:test";
import { buildWorkerRequest } from "./videoGen";

describe("Max first shot anchor plumbing", () => {
  it("forwards the existing first-shot picture path alongside the anchor flag", () => {
    const request = buildWorkerRequest("ltx25max", { modelDir: "/models/ltx", tokenizerDir: "/models/gemma", textEncoderDir: "/models/gemma" }, {
      prompt: "A talking head continues speaking", negativePrompt: null, imagePath: null,
      anchorToShot1: true, anchorImagePath: "/home/media/film/shot-1.png",
      width: 1024, height: 576, frames: 73, seed: 17, loras: [], outputDir: "/tmp/out",
    }, "job-1", "/tmp/out/video.mp4", "/tmp/out/poster.jpg");
    expect(request).toMatchObject({ anchor_to_shot_1: true, anchor_image_path: "/home/media/film/shot-1.png" });
  });
});
