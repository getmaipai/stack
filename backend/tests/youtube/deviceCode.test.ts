import { afterEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { youtubeAccountRoutes, __setYouTubeAccountForTests } from "@/routes/youtubeAccount";

const app = new Hono().route("/stack/v1/youtube", youtubeAccountRoutes);
const page = '<script id="base-js" src="/tv/client.js"></script>';
const bundle = 'x={clientId:"fixture-client.invalid",Qa:"fixture-secret.invalid"}';
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const post = (path: string, body: unknown) => app.request(`/stack/v1/youtube${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const fake = (reply: (url: string, init: any) => Response | Promise<Response>, calls: any[]) => async (purpose: string, url: string, init: any) => { calls.push({ purpose, url, init }); return reply(url, init); };

afterEach(() => __setYouTubeAccountForTests(null));

test("device start scrapes identity and sends device code through YouTube egress", async () => {
  const calls: any[] = [];
  __setYouTubeAccountForTests(fake((url) => url.endsWith("/tv") ? new Response(page) : url.endsWith("client.js") ? new Response(bundle) : json({ device_code: "fixture-device.invalid", user_code: "FAKE-CODE", verification_url: "https://verify.invalid", interval: 5, expires_in: 60 }), calls) as any);
  const response = await post("/account/device", {});
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ device_code: "fixture-device.invalid", user_code: "FAKE-CODE", verification_url: "https://verify.invalid", interval: 5, expires_in: 60 });
  expect(calls.map((x) => x.purpose)).toEqual(["youtube", "youtube", "youtube"]);
  expect(calls.every((x) => x.init.background === false && x.init.maxRedirects === 0)).toBe(true);
  expect(calls[2].init.body).toContain("device_model=ytlr%3A%3A");
});

test("concurrent requests share one identity scrape and retry a rejected client once", async () => {
  const calls: any[] = []; let scrapes = 0; let first = true;
  __setYouTubeAccountForTests(fake((url, init) => {
    if (url.endsWith("/tv")) { scrapes++; return new Response(page); }
    if (url.endsWith("client.js")) return new Response(bundle);
    if (url.endsWith("/device/code") && first) { first = false; return json({ error: "invalid_client" }); }
    return json({ device_code: "fixture-device.invalid", user_code: "FAKE-CODE", verification_url: "https://verify.invalid", interval: 5, expires_in: 60 });
  }, calls) as any);
  const [a, b] = await Promise.all([post("/account/device", {}), post("/account/device", {})]);
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  expect(scrapes).toBe(2);
  expect(calls.every((x) => x.purpose === "youtube")).toBe(true);
});

test("poll maps every device authorization state and returns token pair when linked", async () => {
  for (const [oauth, status] of [["authorization_pending", "pending"], ["slow_down", "slow_down"], ["expired_token", "expired"], ["access_denied", "denied"]]) {
    const calls: any[] = [];
    __setYouTubeAccountForTests(fake((url) => url.endsWith("/tv") ? new Response(page) : url.endsWith("client.js") ? new Response(bundle) : json({ error: oauth }), calls) as any);
    const response = await post("/account/poll", { device_code: "fixture-device.invalid" });
    expect(await response.json()).toEqual({ status });
    expect(calls.every((x) => x.purpose === "youtube")).toBe(true);
  }
  const calls: any[] = [];
  __setYouTubeAccountForTests(fake((url) => url.endsWith("/tv") ? new Response(page) : url.endsWith("client.js") ? new Response(bundle) : json({ access_token: "fixture-access.invalid", refresh_token: "fixture-refresh.invalid", expires_in: 3600 }), calls) as any);
  expect(await (await post("/account/poll", { device_code: "fixture-device.invalid" })).json()).toEqual({ status: "linked", access_token: "fixture-access.invalid", refresh_token: "fixture-refresh.invalid", expires_in: 3600 });
});

test("refresh and revoke keep credentials in form bodies and refresh invalid_grant is 401", async () => {
  const calls: any[] = [];
  __setYouTubeAccountForTests(fake((url, init) => url.endsWith("/tv") ? new Response(page) : url.endsWith("client.js") ? new Response(bundle) : url.endsWith("/revoke") ? new Response(null, { status: 200 }) : json({ error: "invalid_grant" }), calls) as any);
  const refresh = await post("/account/refresh", { refresh_token: "fixture-refresh.invalid" });
  expect(refresh.status).toBe(401); expect(await refresh.json()).toMatchObject({ code: "expired" });
  const revoke = await post("/account/revoke", { token: "fixture-revoke.invalid" });
  expect(revoke.status).toBe(200); expect(await revoke.json()).toEqual({ ok: true });
  expect(calls.at(-1).url).toContain("/oauth2/revoke");
  expect(calls.at(-1).url).not.toContain("fixture-revoke.invalid");
  expect(calls.at(-1).init.body).toContain("token=fixture-revoke.invalid");
  expect(calls.every((x) => x.purpose === "youtube")).toBe(true);
});

test("upstream descriptions and credentials never reach route errors or console output", async () => {
  const calls: any[] = []; const output: string[] = [];
  const spies = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")];
  for (const spy of spies) spy.mockImplementation((...args: any[]) => { output.push(args.map(String).join(" ")); });
  try {
    __setYouTubeAccountForTests(fake((url) => url.endsWith("/tv") ? new Response(page) : url.endsWith("client.js") ? new Response(bundle) : json({ error: "server_error", error_description: "fixture-access.invalid fixture-secret.invalid" }), calls) as any);
    const response = await post("/account/refresh", { refresh_token: "fixture-access.invalid" });
    const body = await response.text();
    expect(body).not.toContain("fixture-access.invalid");
    expect(body).not.toContain("fixture-secret.invalid");
    expect(output.join(" ")).not.toContain("fixture-access.invalid");
    expect(output.join(" ")).not.toContain("fixture-secret.invalid");
  } finally { for (const spy of spies) spy.mockRestore(); }
});
