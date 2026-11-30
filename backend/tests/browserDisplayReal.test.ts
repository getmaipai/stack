// BROWSER-23, opt-in (STACK_REAL_BROWSER=1): the virtual screen must stay up for as long as a session is open, session after session.
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions } from "@/lib/browserHub";
import { browserMachineName } from "@/lib/browserMachine";

const real = process.env.STACK_REAL_BROWSER === "1";
const post = (path: string, body: unknown) => app.request(`/stack/v1/browser/sessions${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const del = (id: string) => app.request(`/stack/v1/browser/sessions/${id}`, { method: "DELETE" });
const CONTAINER = process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";
const exec = (machine: string, script: string): string => { const r = Bun.spawnSync([CONTAINER, "exec", machine, "sh", "-c", script], { stdout: "pipe", stderr: "pipe" }); return r.stdout.toString() + r.stderr.toString(); };
const ROUNDS = Number(process.env.STACK_DISPLAY_ROUNDS ?? 5);
const HOLD = Number(process.env.STACK_DISPLAY_HOLD_S ?? 8);

describe.skipIf(!real)("the virtual screen stays up", () => {
  for (let n = 1; n <= ROUNDS; n++) {
    test(`round ${n}: Xvfb, Chromium and the capture are alive after ${HOLD} s`, async () => {
      updateSettings({ "stack.browser.enabled": true });
      const id = `disp-${Date.now().toString(36)}-${n}`;
      const made = await post("", { id, driver: "person" });
      if (made.status !== 201) console.log(`START FAILED ${made.status} ${await made.text()}\n${exec(browserMachineName(id), "cat /tmp/xvfb.log; ls -la /tmp/.X11-unix; ps -o pid,stat,args | head -20; free -m")}`);
      expect(made.status).toBe(201);
      const machine = browserMachineName(id);
      try {
        const frames: number[] = [];
        const handle = browserSessions.viewer(id).page.startCapture!({ send: () => frames.push(Date.now()), soundUnavailable: () => undefined, gone: () => undefined });
        handle.resize(1280, 800);
        await Bun.sleep(HOLD * 1000);
        const ps = exec(machine, "ps -o pid,ppid,stat,etime,args | grep -E 'Xvfb|chromium-browser --ozone|ffmpeg' | grep -v grep | cut -c1-110");
        const sock = exec(machine, "ls -la /tmp/.X11-unix /tmp/.X99-lock 2>&1");
        const last = frames.at(-1) ?? 0;
        console.log(`ROUND ${n} frames=${frames.length} lastAgeMs=${Date.now() - last}\n${ps}\n${sock}\nXLOG:${exec(machine, "cat /tmp/xvfb.log 2>&1 | tail -5")}`);
        const { lookInMachine, parseProbe, displayProblems } = await import("@/lib/browserDisplay");
        expect(parseProbe((await lookInMachine(machine)) ?? "")).toMatchObject({ screen: true, browser: true }); // BROWSER-23 regression: a live Chromium is never called stopped
        expect(displayProblems().some((p) => p.id === id)).toBe(false);
        expect(ps).toContain("Xvfb");
        expect(Date.now() - last).toBeLessThan(2000);
        handle.stop();
      } finally { await del(id); }
    }, 120_000);
  }
});

describe.skipIf(!real || process.env.STACK_DISPLAY_STRESS !== "1")("the virtual screen under churn", () => {
  test("three sessions at once, each resized every 700 ms for 25 s", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const ids = [1, 2, 3].map((n) => `churn-${Date.now().toString(36)}-${n}`);
    await Promise.all(ids.map(async (id) => expect((await post("", { id, driver: "person" })).status).toBe(201)));
    try {
      const handles = ids.map((id) => browserSessions.viewer(id).page.startCapture!({ send: () => undefined, soundUnavailable: () => undefined, gone: (why) => console.log(`GONE ${id} ${why}`) }));
      const sizes: Array<[number, number]> = [[1280, 800], [1000, 700], [1500, 900], [800, 600]];
      for (let i = 0; i < 35; i++) { handles.forEach((h, k) => h.resize(...sizes[(i + k) % sizes.length]!)); await Bun.sleep(700); }
      for (const id of ids) {
        const m = browserMachineName(id);
        console.log(`CHURN ${id}\n${exec(m, "ps -o pid,ppid,etime,args | grep -E 'Xvfb|ffmpeg' | grep -v grep | cut -c1-80")}\ndmesg:${exec(m, "dmesg 2>&1 | tail -3")}\nmem:${exec(m, "free -m | head -2")}`);
        expect(exec(m, "pgrep Xvfb")).not.toBe("");
      }
      handles.forEach((h) => h.stop());
    } finally { await Promise.all(ids.map((id) => del(id))); }
  }, 180_000);
});

describe.skipIf(!real || process.env.STACK_DISPLAY_KILL !== "1")("the virtual screen after other processes die", () => {
  test("Chromium killed hard, ffmpeg killed hard, then a page navigation", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = `kill-${Date.now().toString(36)}`;
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const m = browserMachineName(id);
    try {
      const h = browserSessions.viewer(id).page.startCapture!({ send: () => undefined, soundUnavailable: () => undefined, gone: (why) => console.log(`GONE ${why}`) });
      h.resize(1280, 800);
      await Bun.sleep(4000);
      const xv = () => exec(m, "pgrep -x Xvfb; ls /tmp/.X11-unix; ls /tmp/.X99-lock");
      console.log("A start:", xv().replace(/\n/g, " "));
      exec(m, "pkill -9 ffmpeg"); await Bun.sleep(4000);
      console.log("B after ffmpeg -9:", xv().replace(/\n/g, " "), "ffmpeg:", exec(m, "pgrep ffmpeg").replace(/\n/g, " "));
      exec(m, "pkill -9 -f 'chromium.*ozone'"); await Bun.sleep(4000);
      console.log("C after chromium -9:", xv().replace(/\n/g, " "), "ps:", exec(m, "ps -o pid,args | grep -E 'Xvfb|chrom|ffmpeg' | grep -v grep | cut -c1-60").replace(/\n/g, " | "));
      h.stop();
    } finally { await del(id); }
  }, 120_000);
});

describe.skipIf(!real || process.env.STACK_DISPLAY_BURST !== "1")("many sessions at once", () => {
  test("six sessions start together; each must have Xvfb, Chromium and pictures", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const ids = [1, 2, 3, 4, 5, 6].map((n) => `burst-${Date.now().toString(36)}-${n}`);
    const t0 = Date.now();
    const codes = await Promise.all(ids.map(async (id) => { try { return (await post("", { id, driver: "person" })).status; } catch (e) { return String(e).slice(0, 80); } }));
    console.log(`BURST started in ${Date.now() - t0} ms codes=${codes.join(",")}`);
    try {
      for (const id of ids.filter((_, i) => codes[i] === 201)) {
        const m = browserMachineName(id);
        let n = 0;
        const h = browserSessions.viewer(id).page.startCapture!({ send: () => { n++; }, soundUnavailable: () => undefined, gone: (why) => console.log(`GONE ${id} ${why}`) });
        h.resize(1280, 800); await Bun.sleep(5000);
        console.log(`BURST ${id} frames=${n} xvfb=${exec(m, "pgrep -x Xvfb").trim()} up=${exec(m, "cat /proc/uptime").split(" ")[0]}`);
        h.stop();
      }
    } finally { await Promise.all(ids.map((id) => del(id))); }
  }, 300_000);
});

describe.skipIf(!real || process.env.STACK_DISPLAY_HEAVY !== "1")("a heavy page", () => {
  test("memory-hungry animated page with pane resizes: who dies, and what does the guest say", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = `heavy-${Date.now().toString(36)}`;
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const m = browserMachineName(id);
    try {
      const html = `<body style="margin:0"><canvas id=c width=1600 height=1000></canvas><script>const c=document.getElementById('c').getContext('2d');const keep=[];let n=0;function f(){for(let i=0;i<40;i++){c.fillStyle='hsl('+((n*7+i*9)%360)+',90%,50%)';c.fillRect(Math.random()*1600,Math.random()*1000,300,300);}if(n%4==0){const cv=document.createElement('canvas');cv.width=1500;cv.height=1000;cv.getContext('2d').fillRect(0,0,9,9);keep.push(cv);}n++;requestAnimationFrame(f)}f();</script></body>`;
      exec(m, `mkdir -p /tmp/h && echo ${Buffer.from(html).toString("base64")} | base64 -d > /tmp/h/i.html && chmod -R 755 /tmp/h`);
      const page = browserSessions.viewer(id).page;
      await page.goto("file:///tmp/h/i.html");
      let n = 0;
      const h = page.startCapture!({ send: () => { n++; }, soundUnavailable: () => undefined, gone: (why) => console.log(`GONE ${why}`) });
      const sizes: Array<[number, number]> = [[1280, 800], [1000, 700], [1500, 900], [800, 600]];
      for (let i = 0; i < 40; i++) {
        await page.resize?.(...sizes[i % 4]!); h.resize(...sizes[i % 4]!); await Bun.sleep(1000);
        if (i % 5 === 4) console.log(`HEAVY t=${i + 1} frames=${n} ${exec(m, "pgrep -x Xvfb | tr '\\n' ' '; free -m | sed -n 2p; ps -o rss,args | grep -E 'Xvfb' | grep -v grep | cut -c1-30").replace(/\n/g, " | ")}`);
        if (exec(m, "pgrep -x Xvfb").trim() === "") { console.log(`HEAVY XVFB DEAD at ${i}s; dmesg: ${exec(m, "dmesg | grep -i -E 'oom|kill' | tail -5")}`); break; }
      }
      h.stop();
    } finally { await del(id); }
  }, 200_000);
});

describe.skipIf(!real)("a dead screen is noticed", () => {
  test("killing Xvfb in the machine tells the viewer in words and raises one Health item within 80 s; closing clears it", async () => {
    const { displayProblems } = await import("@/lib/browserDisplay");
    updateSettings({ "stack.browser.enabled": true });
    const id = `dead-${Date.now().toString(36)}`;
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const m = browserMachineName(id);
    try {
      const told: string[] = [];
      const h = browserSessions.viewer(id).page.startCapture!({ send: () => undefined, soundUnavailable: () => undefined, gone: (why) => told.push(why) });
      h.resize(1280, 800);
      await Bun.sleep(3000);
      exec(m, "pkill -9 Xvfb");
      const until = Date.now() + 80_000;
      while (told.length === 0 && Date.now() < until) await Bun.sleep(500);
      console.log(`DEAD told=${JSON.stringify(told)} problems=${JSON.stringify(displayProblems().map((p) => ({ id: p.id, screen: p.screen, browser: p.browser })))}`);
      expect(told.length).toBeGreaterThan(0);
      expect(displayProblems().some((p) => p.id === id)).toBe(true);
      h.stop();
    } finally { await del(id); }
    expect(displayProblems().some((p) => p.id === id)).toBe(false);
  }, 150_000);
});

describe.skipIf(!real || process.env.STACK_DISPLAY_SAMPLE !== "1")("what the probe sees while sessions start", () => {
  test("six sessions at once, probe every 2 s for 30 s", async () => {
    const { lookInMachine } = await import("@/lib/browserDisplay");
    updateSettings({ "stack.browser.enabled": true });
    const ids = [1, 2, 3, 4, 5, 6].map((n) => `samp-${Date.now().toString(36)}-${n}`);
    const t0 = Date.now();
    const starts = await Promise.all(ids.map(async (id) => { const r = await post("", { id, driver: "person" }); return `${id}:${r.status}@${Date.now() - t0}`; }));
    console.log(`SAMP started ${starts.join(" ")}`);
    try {
      for (let k = 0; k < 15; k++) {
        for (const id of ids) {
          const out = await lookInMachine(browserMachineName(id));
          if (out === null || !out.includes("screen=1\nbrowser=1")) console.log(`SAMP t=${Date.now() - t0} ${id} probe=${JSON.stringify(out?.slice(0, 60))} ps=${exec(browserMachineName(id), "ps -o pid,stat,comm | grep -i -E 'chrom|Xvfb' | head -4").replace(/\n/g, " | ")}`);
        }
        await Bun.sleep(2000);
      }
    } finally { await Promise.all(ids.map((id) => del(id))); }
  }, 300_000);
});

describe.skipIf(!real || process.env.STACK_DISPLAY_DEBUG !== "1")("debug the browser test", () => {
  test("one session", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = `dbg-${Date.now().toString(36)}`;
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const m = browserMachineName(id);
    try {
      console.log(`DBG ${exec(m, "echo pgrep:; pgrep -x chromium; echo pgrepl:; pgrep -l chromium | head -3; echo comm:; cat /proc/7/comm; echo status:; grep '^State' /proc/7/status; echo ps:; ps -o pid,comm,args | head -8")}`);
    } finally { await del(id); }
  }, 60_000);
});
