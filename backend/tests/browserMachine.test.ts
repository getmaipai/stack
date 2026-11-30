// BROWSER-02a: the pure builders for a hosted browser machine. The flag list is the security review, so it is matched
// exactly; the three forbidden flags are what keeps the debugging pipe private and the proxy the only way out.
import { expect, test } from "bun:test";
import { BROWSER_MACHINE_PREFIX, browserMachineName, browserRunArgs, chromiumArgs } from "@/lib/browserMachine";

const run = { id: "sage-0001", image: "maipai/browser:1", gateway: "192.0.2.1", allowedPorts: [8118, 3000], cpus: 2, memoryGb: 3 };

test("the machine name uses the browser prefix and the session id", () => {
  expect(BROWSER_MACHINE_PREFIX).toBe("maipai-brw-");
  expect(browserMachineName("sage-0001")).toBe("maipai-brw-sage-0001");
});

test("chromium starts with exactly the reviewed flags", () => {
  expect(chromiumArgs({ proxy: "192.0.2.1:8118" })).toEqual([
    "--ozone-platform=x11",
    "--kiosk",
    "--window-position=0,0",
    "--window-size=2000,1334",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--remote-debugging-pipe",
    "--disable-dev-shm-usage",
    "--proxy-server=http://192.0.2.1:8118",
    "--disable-quic",
    "--disable-extensions",
    "--disable-sync",
    "--disable-component-update",
    "--disable-background-networking",
    "--no-pings",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--disable-default-apps",
    "--disable-breakpad",
    "--metrics-recording-only",
    "--password-store=basic",
    "--disable-blink-features=AutomationControlled",
    "--force-device-scale-factor=1.25",
    "--disable-smooth-scrolling",
    "--num-raster-threads=4",
    "--lang=en-US",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-features=OptimizationHints,OptimizationGuideModelDownloading,OptimizationTargetPrediction,Translate,MediaRouter,NetworkTimeServiceQuerying,AutofillServerCommunication,SafeBrowsingEnhancedProtection,PrivacySandboxSettings4,GCM,SigninInterception,DialMediaRouteProvider",
    "--no-first-run",
    "--no-default-browser-check",
    "--user-data-dir=/tmp/profile",
    "about:blank",
  ]);
  expect(chromiumArgs({ proxy: "example.com:8118", profileDir: "/var/brw/profile" }).at(-2)).toBe("--user-data-dir=/var/brw/profile");
});

test("chromium takes no sandbox escape, no debugging port and no debugging address", () => {
  const args = chromiumArgs({ proxy: "192.0.2.1:8118" });
  for (const forbidden of ["--no-sandbox", "--remote-debugging-port", "--remote-debugging-address"]) {
    expect(args.some((arg) => arg.startsWith(forbidden))).toBe(false);
  }
});

test("a proxy that is not host and port is refused", () => {
  expect(() => chromiumArgs({ proxy: "192.0.2.1" })).toThrow("The browser proxy must be an address and port like 192.0.2.1:8118.");
  expect(() => chromiumArgs({ proxy: "" })).toThrow();
  expect(() => chromiumArgs({ proxy: "http://192.0.2.1:8118" })).toThrow();
});

test("a session id that is not 6 to 40 lowercase letters, digits or dashes is refused", () => {
  const message = "The browser session id must be 6 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";
  expect(() => browserMachineName("Sage-0001")).toThrow(message);
  expect(() => browserMachineName("-sage-1")).toThrow(message);
  expect(() => browserMachineName("sage")).toThrow(message);
  expect(() => browserRunArgs({ ...run, id: "too short" })).toThrow(message);
});

test("the run args carry the label, the network and the ports, and mount nothing", () => {
  const args = browserRunArgs(run);
  expect(args.slice(0, 2)).toEqual(["run", "-d"]);
  expect(args).toContain("--name");
  expect(args[args.indexOf("--name") + 1]).toBe("maipai-brw-sage-0001");
  expect(args).toEqual(expect.arrayContaining(["--label", "maipai.browser=1", "--network", "maipai-sandbox-net", "--no-dns", "--cap-add", "CAP_NET_ADMIN"]));
  expect(args).not.toContain("--mount");
  expect(args.filter((arg) => arg.startsWith("--mount"))).toHaveLength(0);
  expect(args[args.indexOf("--cpus") + 1]).toBe("2");
  expect(args[args.indexOf("--memory") + 1]).toBe("3g");
  expect(args).toContain("-e");
  expect(args).toContain("SANDBOX_ALLOW_ADDR=192.0.2.1");
  expect(args).toContain("SANDBOX_ALLOW_PORTS=8118,3000");
  expect(args.at(-1)).toBe("maipai/browser:1");
});

test("the ports join once, and a bad port list names the problem", () => {
  expect(browserRunArgs({ ...run, allowedPorts: [8118, 8118, 3000] })).toContain("SANDBOX_ALLOW_PORTS=8118,3000");
  expect(() => browserRunArgs({ ...run, allowedPorts: [] })).toThrow("A browser machine needs at least one allowed port on the gateway address.");
  expect(() => browserRunArgs({ ...run, allowedPorts: [0] })).toThrow("The browser port 0 is not valid. Use a whole port from 1 to 65535.");
  expect(() => browserRunArgs({ ...run, allowedPorts: [65_536] })).toThrow("The browser port 65536 is not valid. Use a whole port from 1 to 65535.");
});
