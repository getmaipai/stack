// BROWSER-SIZE, opt-in (STACK_REAL_BROWSER=1): the hosted page's layout viewport, the captured region and what the pane shows agree after every pane resize.
// A ruler page paints a red frame on the edge of its own viewport (100vw by 100vh) and writes window.innerWidth/innerHeight; the guest screen is read at the
// pixels just inside and just outside the capture region's right and bottom edge.
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions } from "@/lib/browserHub";
import { browserMachineName, SCREEN_DENSITY } from "@/lib/browserMachine";

const real = process.env.STACK_REAL_BROWSER === "1";
const post = (path: string, body: unknown) => app.request(`/stack/v1/browser/sessions${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const CONTAINER = process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";
const exec = (machine: string, script: string): string => Bun.spawnSync([CONTAINER, "exec", machine, "sh", "-c", script], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
const pixel = (machine: string, x: number, y: number): [number, number, number] => {
  const out = Bun.spawnSync([CONTAINER, "exec", machine, "sh", "-c", `ffmpeg -loglevel error -f x11grab -video_size 1x1 -i :99+${x},${y} -frames:v 1 -f rawvideo -pix_fmt rgb24 - | od -An -tu1`], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim().split(/\s+/).map(Number);
  return [out[0] ?? -1, out[1] ?? -1, out[2] ?? -1];
};
const isRed = (p: [number, number, number]): boolean => p[0] > 200 && p[1] < 60 && p[2] < 60;

const PANES: Array<[number, number]> = [[1375, 798], [900, 600], [1600, 1000], [700, 500], [1200, 1067], [1375, 798]];

describe.skipIf(!real)("the page's viewport equals the captured region", () => {
  test("after every pane resize the red frame sits on the capture region's right and bottom edge", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = "real-size-1";
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const machine = browserMachineName(id);
    try {
      exec(machine, `mkdir -p /tmp/clip; printf '%s' '<body style="margin:0"><style>html{box-shadow:inset 0 0 0 4px red;width:100vw;height:100vh}</style><div id=o style="font:20px monospace;padding:10px"></div><script>function f(){o.textContent="W="+innerWidth+" H="+innerHeight+" DPR="+devicePixelRatio}f();onresize=f</script></body>' > /tmp/clip/ruler.html; chmod 644 /tmp/clip/ruler.html`);
      exec(machine, `printf '%s' '<body style="margin:0"><style>html{box-shadow:inset 0 0 0 4px red;width:100vw;height:100vh}</style><a target=_blank href="tab2.html" style="font:40px monospace;display:block;padding:20px">OPEN TAB</a></body>' > /tmp/clip/opener.html; printf '%s' '<body style="margin:0"><style>html{box-shadow:inset 0 0 0 4px red;width:100vw;height:100vh}</style><div id=o style="font:20px monospace;padding:10px"></div><script>function f(){o.textContent="TAB2 W="+innerWidth}f();onresize=f</script></body>' > /tmp/clip/tab2.html; chmod 644 /tmp/clip/*`);
      const viewer = browserSessions.viewer(id);
      const capture = viewer.page.startCapture!({ send: () => undefined, soundUnavailable: () => undefined, gone: (why) => { throw new Error(why); } });
      await viewer.page.goto("file:///tmp/clip/ruler.html");
      const rows: string[] = [];
      for (const [w, h] of PANES) {
        await viewer.page.resize?.(w, h); capture.resize(w, h);
        await Bun.sleep(1500);
        const size = capture.currentSize;
        const text = await viewer.page.innerText();
        const m = /W=(\d+) H=(\d+) DPR=([\d.]+)/.exec(text);
        const innerW = Number(m?.[1]), innerH = Number(m?.[2]);
        const inside = pixel(machine, size.width - 2, Math.round(size.height / 2));
        const outside = pixel(machine, size.width + 3, Math.round(size.height / 2));
        const bottom = pixel(machine, Math.round(size.width / 2), size.height - 2);
        rows.push(`pane ${w}x${h} capture ${size.width}x${size.height} page ${innerW}x${innerH}@${m?.[3]} edgeRed=${isRed(inside)} bottomRed=${isRed(bottom)} outsideRed=${isRed(outside)}`);
        expect(Math.abs(innerW * SCREEN_DENSITY - size.width)).toBeLessThanOrEqual(2);
        expect(Math.abs(innerH * SCREEN_DENSITY - size.height)).toBeLessThanOrEqual(2);
        expect(isRed(inside)).toBe(true);
        expect(isRed(bottom)).toBe(true);
      }
      // A popup (target=_blank): it opens at the whole screen's size, so it must be given the pane's size and brought up as the shown tab.
      await viewer.page.goto("file:///tmp/clip/opener.html");
      await Bun.sleep(600);
      await viewer.page.pointer({ type: "move", x: 100, y: 40 }); await viewer.page.pointer({ type: "down", x: 100, y: 40 }); await viewer.page.pointer({ type: "up", x: 100, y: 40 });
      await Bun.sleep(1500);
      const size = capture.currentSize;
      const popupText = await viewer.page.innerText();
      const popupW = Number(/W=(\d+)/.exec(popupText)?.[1]);
      rows.push(`popup: page ${popupW} capture ${size.width} edgeRed=${isRed(pixel(machine, size.width - 2, Math.round(size.height / 2)))}`);
      expect(popupText).toContain("TAB2");
      expect(Math.abs(popupW * SCREEN_DENSITY - size.width)).toBeLessThanOrEqual(2);
      expect(isRed(pixel(machine, size.width - 2, Math.round(size.height / 2)))).toBe(true);
      console.log(`SIZING\n${rows.join("\n")}`);
      await capture.stop();
    } finally { await app.request(`/stack/v1/browser/sessions/${id}`, { method: "DELETE" }); }
  }, 120_000);
});
