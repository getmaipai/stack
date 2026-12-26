// A throw no route caught answers JSON with a next step; an HTTPException keeps its own response.
import { expect, spyOn, test } from "bun:test";
import { HTTPException } from "hono/http-exception";
import { app } from "@/app";

app.get("/__test/throws", () => { throw new Error("boom"); });
app.get("/__test/http", () => { throw new HTTPException(418, { res: new Response("teapot", { status: 418 }) }); });

test("an uncaught throw is a JSON 500 that says what to do, and is logged", async () => {
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await app.request("/__test/throws");
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.json() as { error: string; code: string };
    expect(body.code).toBe("internal");
    expect(body.error).toContain("Try again");
    expect(logged).toHaveBeenCalled();
  } finally { logged.mockRestore(); }
});

test("an HTTPException passes through with its own response", async () => {
  const response = await app.request("/__test/http");
  expect(response.status).toBe(418);
  expect(await response.text()).toBe("teapot");
});
