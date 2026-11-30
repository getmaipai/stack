// BROWSER-02a: the pure builders for a hosted browser machine. Nothing here touches the container system or the disk;
// lib/sandbox.ts owns those calls. Design: docs/plans/hosted-browser-2026-11-28.md (the BROWSER-01 spike result and the Fable review).
// The machine has no workspace, so it takes no mount, and Chromium talks over the debugging pipe instead of a loopback port.
import { SANDBOX_NETWORK } from "@/lib/sandbox";

export const BROWSER_MACHINE_PREFIX = "maipai-brw-";
export const BROWSER_LABEL = "maipai.browser=1";
/** The profile lives inside the machine and dies with it; nothing is carried between sessions. */
export const DEFAULT_PROFILE_DIR = "/tmp/profile";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{5,39}$/;
const PROXY_PATTERN = /^[\w.\[\]:-]+:\d{1,5}$/;
const ID_MESSAGE = "The browser session id must be 6 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";
const PROXY_MESSAGE = "The browser proxy must be an address and port like 192.0.2.1:8118.";

/** The container name for a browser session; the id carries the same rules as a sandbox id. */
export const browserMachineName = (id: string): string => {
  if (!ID_PATTERN.test(id)) throw new Error(ID_MESSAGE);
  return `${BROWSER_MACHINE_PREFIX}${id}`;
};

export interface ChromiumOptions {
  /** The route's relay as `host:port`; the only way out of the machine. */
  proxy: string;
  /** Where Chromium keeps its profile inside the machine. */
  profileDir?: string;
}

/** The machine's virtual screen (Xvfb) and the browser's own pixel density. The picture is a grab of this screen (BROWSER-19), so the density is real: a pane of 1600 by 1000 CSS pixels is 2000 by 1250 pixels. */
export const SCREEN_DISPLAY = ":99";
export const SCREEN_DENSITY = 1.25;
export const SCREEN_WIDTH = 2000;
export const SCREEN_HEIGHT = 1334;

/** How Chromium starts: headful on the virtual screen (the capture grabs real pixels), the debugging pipe over fds 3 and 4, no first-run noise, and the relay as its proxy. */
export const chromiumArgs = (o: ChromiumOptions): string[] => {
  if (!PROXY_PATTERN.test(o.proxy)) throw new Error(PROXY_MESSAGE);
  return [
    // A real window filling the screen, no browser chrome around the page; the page is always on a screen, so nothing is ever treated as hidden or throttled.
    "--ozone-platform=x11",
    "--kiosk",
    "--window-position=0,0",
    `--window-size=${SCREEN_WIDTH},${SCREEN_HEIGHT}`,
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--remote-debugging-pipe", // no loopback port for another process in the machine to pick up.
    "--disable-dev-shm-usage",
    `--proxy-server=http://${o.proxy}`,
    "--disable-quic", // UDP is dropped by the lock, so QUIC only fails slowly.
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
    // A person using this browser is not an automation script: without these Google and similar sites answer with a challenge that never ends.
    "--disable-blink-features=AutomationControlled",
    // Scrolling: the viewer already sends steps, so Chromium's own scroll animation only adds frames nobody sees; more raster threads draw new tiles sooner.
    // The picture is a grab of the real screen, so the browser's own density is the density of the picture (1.25: text stays sharp and a frame costs 1.56 times the pixels; 1.5 measured slower on the guest).
    `--force-device-scale-factor=${SCREEN_DENSITY}`,
    "--disable-smooth-scrolling",
    "--num-raster-threads=4",
    "--lang=en-US",
    // Sound: pages play into the machine's null sink at once, so a viewer who switches sound on hears the page from where it is, with no click needed.
    "--autoplay-policy=no-user-gesture-required",
    // The browser's own Google services (sign-in, push, hints, time, translate): none is wanted, and each would be a connection at the relay.
    "--disable-features=OptimizationHints,OptimizationGuideModelDownloading,OptimizationTargetPrediction,Translate,MediaRouter,NetworkTimeServiceQuerying,AutofillServerCommunication,SafeBrowsingEnhancedProtection,PrivacySandboxSettings4,GCM,SigninInterception,DialMediaRouteProvider",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${o.profileDir ?? DEFAULT_PROFILE_DIR}`,
    "about:blank",
  ];
};

export interface BrowserRunOptions {
  id: string;
  image: string;
  /** The gateway address on the sandbox network; the only place the machine may reach. */
  gateway: string;
  /** TCP ports on the gateway address this session may reach (the relay, and Home's port for the viewer). */
  allowedPorts: number[];
  cpus: number;
  memoryGb: number;
}

/** The `container run` args for one browser machine: same network and lock as a Code machine, but no workspace to mount. */
export const browserRunArgs = (o: BrowserRunOptions): string[] => {
  const machine = browserMachineName(o.id);
  if (o.allowedPorts.length === 0) throw new Error("A browser machine needs at least one allowed port on the gateway address.");
  const outside = o.allowedPorts.find((port) => !Number.isInteger(port) || port < 1 || port > 65_535);
  if (outside !== undefined) throw new Error(`The browser port ${outside} is not valid. Use a whole port from 1 to 65535.`);
  return [
    "run", "-d", "--name", machine,
    "--label", BROWSER_LABEL,
    "--network", SANDBOX_NETWORK, "--no-dns",
    "--cpus", String(o.cpus), "--memory", `${o.memoryGb}g`,
    "--cap-add", "CAP_NET_ADMIN", // for the lock step only; the entry script drops it for good.
    "-e", `SANDBOX_ALLOW_ADDR=${o.gateway}`, "-e", `SANDBOX_ALLOW_PORTS=${[...new Set(o.allowedPorts)].join(",")}`,
    o.image,
  ];
};
