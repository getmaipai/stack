import { expect, test } from "bun:test";
import { app } from "@/app";

// Regression: the route called `c.req.formData().catch(...)`, which throws "catch is not a function" (a 500) once the
// request layer has already read the form. Found on the live hub 2026-12-22.
test("POST /v1/voice/prepare reads a multipart upload without crashing", async () => {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(100)], "a.wav", { type: "audio/wav" }));
  form.append("isolate", "false");
  const response = await app.request("/v1/voice/prepare", { method: "POST", body: form });
  expect(response.status).not.toBe(500);
  expect([200, 400, 422, 503]).toContain(response.status);
});
