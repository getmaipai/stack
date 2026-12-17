// PERCEPT-16: POST /v1/images/body/keypoints. One JPEG in, the joints and posture of each person out, in memory only.
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { PoseError, poseService } from "@/pose/poseKeypoints";

const FormSchema = z.object({
  image: z.custom<File>((value) => value instanceof File, "Send one JPEG picture.").openapi({ type: "string", format: "binary" }),
});
const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const JointSchema = z.object({ x: z.number(), y: z.number(), confidence: z.number() });
const ResultSchema = z.object({
  people: z.array(z.object({
    keypoints: z.record(z.string(), JointSchema).openapi({ description: "Joints such as left_shoulder, as fractions of the picture, origin at the top left." }),
    posture: z.enum(["upright", "lying", "unknown"]),
  })),
  cost: z.object({ ms: z.number() }),
});
const failure = (description: string) => ({ content: { "application/json": { schema: ErrorSchema } }, description });

const runFind = async (c: Context<AppEnv, any, { in: { form: z.infer<typeof FormSchema> }; out: { form: z.infer<typeof FormSchema> } }>) => {
  const form = c.req.valid("form");
  try {
    const result = await poseService.find(new Uint8Array(await form.image.arrayBuffer()), c.req.raw.signal);
    return c.json(result as z.infer<typeof ResultSchema>, 200);
  } catch (error) {
    if (error instanceof PoseError) return c.json({ error: error.message, code: error.code }, error.status as 500);
    return c.json({ error: `Finding body keypoints failed: ${error instanceof Error ? error.message : String(error)}. Try again.`, code: "failed" }, 500);
  }
};

const poseRoute = createRoute({
  method: "post",
  path: "/images/body/keypoints",
  tags: ["Roles"],
  summary: "Find body keypoints and posture in one picture with Apple's Vision framework, in memory only",
  request: { body: { required: true, content: { "multipart/form-data": { schema: FormSchema } } } },
  responses: {
    200: { content: { "application/json": { schema: ResultSchema } }, description: "Each person's joints and posture. Nothing is stored." },
    413: failure("The picture is over 4 MB."),
    415: failure("Not a complete JPEG."),
    500: failure("Vision could not read this picture, or it took too long."),
    503: failure("This computer cannot run the Vision finder."),
  },
});

export const poseRoutes = apiRouter<AppEnv>();
poseRoutes.openapi(poseRoute, runFind);
