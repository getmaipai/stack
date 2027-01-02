// Stack-owned YouTube reader. The reader pins one resolved route for its lifetime and
// sends every library request through the egress door, where the service wall can count it.
import { egressFetch } from "@/egress/door";
import { DIRECT } from "@/egress/types";
import { serviceWall } from "@/egress/serviceWall/wall";
import { chooseYouTubeExit } from "@/egress/serviceWall/exits";
import { createYouTubeReader } from "./reader";
import { createYouTubeMusicClient } from "./music";
import { NoPlainAddressError, YouTubeReadError } from "./errors";
import { createYouTubeFallback } from "./fallback";
import { YouTubeTokenProvider, type TokenProcess } from "./tokenProvider";
import { bgutilPotPinFor } from "@/media/pins";
import { ensureEngine, engineBinaryPath } from "@/lib/engineInstall";
import { registerOwned } from "@/lib/ownedProcesses";
import { TreeSnapshot } from "@/lib/processTree";
import { log, sanitizeLogText } from "@/lib/log";
import type { Runner } from "@/media/run";

const tokenProviders = new Map<string, YouTubeTokenProvider>();
let tokenProviderFactory: ((route: string, exit: string) => YouTubeTokenProvider) | undefined;
let fallbackOptionsForTests: { runner?: Runner; toolPath?: () => Promise<string>; nodePath?: () => Promise<string> } | undefined;
export function __setYouTubeFallbackOptionsForTests(next: { runner?: Runner; toolPath?: () => Promise<string>; nodePath?: () => Promise<string> } | null): void { fallbackOptionsForTests = next ?? undefined; }
function defaultTokenProvider(route: string, exit: string): YouTubeTokenProvider {
  const pin = bgutilPotPinFor();
  const spawn = async (env: Record<string, string>): Promise<TokenProcess> => {
    if (!pin) throw new Error("No pinned YouTube token provider for this platform.");
    await ensureEngine(pin, () => {}, { activate: false });
    const portServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("", { status: 404 }) });
    const port = portServer.port;
    portServer.stop(true);
    const child = Bun.spawn([engineBinaryPath(pin), "server", "--host", "127.0.0.1", "--port", String(port)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, ...env } });
    let alive = true;
    const tree = new TreeSnapshot(child.pid ?? -1); tree.refresh();
    const owned = registerOwned("youtube-token-provider", tree);
    const exited = child.exited.finally(() => { alive = false; });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 50 && alive; attempt++) { try { const response = await fetch(`${base}/ping`, { signal: AbortSignal.timeout(300) }); if (response.ok) { ready = true; break; } } catch {} await Bun.sleep(100); }
    if (!ready) { child.kill(); await exited; owned.finished(); throw new Error("YouTube token provider did not become ready."); }
    return { alive: () => alive, stop: async () => { if (alive) { await tree.stopAll(2_000); } await exited; owned.finished(); }, mint: async (videoId) => { const response = await fetch(`${base}/get_pot`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content_binding: videoId, proxy: env.HTTPS_PROXY }), signal: AbortSignal.timeout(10_000) }); if (!response.ok) throw new Error("YouTube token provider mint failed."); const data = await response.json() as { poToken?: string }; return data.poToken ?? ""; } };
  };
  return new YouTubeTokenProvider(spawn, route, exit);
}
export function __setYouTubeTokenProviderFactoryForTests(factory: ((route: string, exit: string) => YouTubeTokenProvider) | null): void { tokenProviderFactory = factory ?? undefined; for (const provider of tokenProviders.values()) void provider.stop(); tokenProviders.clear(); }
export async function stopYouTubeTokenProviders(): Promise<void> { const providers = [...tokenProviders.values()]; tokenProviders.clear(); await Promise.all(providers.map((provider) => provider.stop())); }

// How each play was answered since start: the library alone, or the library and then the backup (two requests for one play).
const playCounts = { library: 0, backup: 0 };
export const youtubePlayCounts = (): { library: number; backup: number } => ({ ...playCounts });
export function __resetYouTubePlayCountsForTests(): void { playCounts.library = 0; playCounts.backup = 0; }

export function createStackYouTubeReader(options: { egress?: string; background?: boolean; send?: typeof egressFetch } = {}) {
  const background = options.background ?? true;
  const chosen = chooseYouTubeExit({ ...(options.egress === undefined ? {} : { call: options.egress }), purpose: background ? "youtube.check" : "youtube", host: "www.youtube.com", background }).route;
  const route = chosen === DIRECT ? DIRECT : chosen.name;
  const exit = chosen === DIRECT ? DIRECT : chosen.id;
  // A caller that injects `send` is a test: never download or start the real program for it.
  const tokenProvider = options.send && !tokenProviderFactory ? undefined : (tokenProviders.get(exit) ?? (() => { const provider = tokenProviderFactory?.(route, exit) ?? defaultTokenProvider(route, exit); tokenProviders.set(exit, provider); return provider; })());
  const fetcher = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.clone().text();
    return (options.send ?? egressFetch)(background ? "youtube.check" : "youtube", request.url, {
        egress: route,
        method: request.method,
        headers: request.headers,
        ...(body === undefined ? {} : { body }),
        signal: request.signal,
        background,
        maxRedirects: 0,
    });
  }) as typeof fetch;
  const reader = createYouTubeReader({ fetch: fetcher, ...(tokenProvider ? { mintToken: (videoId) => tokenProvider.mint(videoId) } : {}) });
  const musicFetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const host = new URL(request.url).hostname;
    if (host !== "music.youtube.com" && host !== "youtubei.googleapis.com") throw new YouTubeReadError("refused", `Blocked unexpected YouTube Music host: ${host}`);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.clone().text();
    return (options.send ?? egressFetch)(background ? "youtube.check" : "youtube", request.url, { egress: route, method: request.method, headers: request.headers, ...(body === undefined ? {} : { body }), signal: request.signal, background, maxRedirects: 0 });
  }) as typeof fetch;
  const music = createYouTubeMusicClient({ fetch: musicFetch });
  const fallback = createYouTubeFallback({ route, exit, background, purpose: background ? "youtube.check" : "youtube", ...(fallbackOptionsForTests ?? {}) });
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) {
      if (error instanceof YouTubeReadError && (error.kind === "bot_check" || error.kind === "sign_in") && serviceWall().stoppedUntil("youtube", exit) === null) {
        serviceWall().reportBlock("youtube", exit, error.kind === "bot_check" ? "bot_check" : "sign_in_wall");
      }
      throw error;
    }
  };
  return Object.assign({
    captions: (id: string, read?: { audience?: "adult" | "child" }) => guarded(async () => { let poToken: string | undefined; try { poToken = await tokenProvider?.mint(id); } catch {} return fallback.captions(id, { ...read, poToken }); }),
    // The second method knows neither safety mode nor a result type, so a strict or typed search never falls back to it.
    search: (query: string, read?: Parameters<typeof reader.search>[1]) => guarded(() => read?.safe === "strict" || (read?.filter && read.filter !== "all") ? reader.search(query, read) : fallback.wrap("search", reader.search, (args) => ({ input: args[0], read: args[1] }))(query, read)),
    video: (id: string, read?: Parameters<typeof reader.video>[1]) => guarded(async () => { let poToken: string | undefined; try { poToken = await tokenProvider?.mint(id); } catch {} return fallback.wrap("video", reader.video, (args) => ({ input: args[0], read: { ...args[1], poToken } }))(id, read); }),
    streams: (id: string, read?: Parameters<typeof reader.streams>[1]): ReturnType<typeof reader.streams> => guarded(async () => {
      try { const found = await reader.streams(id, read); playCounts.library++; return found; }
      catch (error) {
        if (!(error instanceof NoPlainAddressError) && (!(error instanceof YouTubeReadError) || error.kind !== "transient")) throw error;
        log("youtube streams library failed; trying backup: kind=%s %s %s", error.kind, sanitizeLogText(error.message), error instanceof NoPlainAddressError ? JSON.stringify(error.diagnostics) : "");
        try { let poToken: string | undefined; try { poToken = await tokenProvider?.mint(id); } catch {} const found = await fallback.streams(id, { ...read, poToken }); playCounts.backup++; return found; }
        catch (fallbackError) {
          const stderr = String((fallbackError as any)?.stderr ?? "").split(/\r?\n/).filter((line) => /^ERROR:/.test(line.trim())).at(-1) ?? "";
          log("youtube streams backup failed: %s", sanitizeLogText(stderr || (fallbackError instanceof Error ? fallbackError.message : "read failed")));
          throw fallbackError;
        }
      }
    }),
    channel: (id: string, read?: Parameters<typeof reader.channel>[1]) => guarded(() => fallback.wrap("channel", reader.channel, (args) => ({ input: args[0], read: args[1] }))(id, read)),
    playlist: (id: string, read?: Parameters<typeof reader.playlist>[1]) => guarded(() => fallback.wrap("playlist", reader.playlist, (args) => ({ input: args[0], read: args[1] }))(id, read)),
    suggest: (query: string, read?: Parameters<typeof reader.suggest>[1]) => guarded(() => reader.suggest(query, read)),
    discover: (kind: "popular" | "trending", read?: Parameters<typeof reader.discover>[1]) => guarded(() => reader.discover(kind, read)),
    comments: (id: string, read?: Parameters<typeof reader.comments>[1]) => guarded(() => reader.comments(id, read)),
    related: (id: string, read?: Parameters<typeof reader.related>[1]) => guarded(() => reader.related(id, read)),
    chapters: (id: string, read?: Parameters<typeof reader.chapters>[1]) => guarded(() => reader.chapters(id, read)),
    heatmap: (id: string, read?: Parameters<typeof reader.heatmap>[1]) => guarded(() => reader.heatmap(id, read)),
    musicSearch: (query: string, audience: "adult" | "child" = "child") => guarded(() => music.search(query, audience)),
    musicArtist: (id: string, audience: "adult" | "child" = "child") => guarded(() => music.artist(id, audience)),
    musicAlbum: (id: string, audience: "adult" | "child" = "child") => guarded(() => music.album(id, audience)),
    musicRadio: (video: string, continuation?: string, audience: "adult" | "child" = "child") => guarded(() => music.radio(video, continuation, audience)),
    musicExplore: (audience: "adult" | "child" = "child") => guarded(() => music.explore(audience)),
    musicGenre: (id: string, audience: "adult" | "child" = "child") => guarded(() => music.genre(id, audience)),
  }, { route });
}
