import { startRelay, issueRelayToken } from "@/egress/relay";
import { EgressError } from "@/egress/types";
import { serviceWall } from "@/egress/serviceWall/wall";

export interface TokenProcess { mint(videoId: string): Promise<string>; stop(): Promise<void>; alive(): boolean; }
export type SpawnTokenProcess = (env: Record<string, string>) => Promise<TokenProcess>;
export type TokenRelay = { start: () => Promise<unknown>; issue: (options: { purpose: "youtube"; egress: string; background: boolean }) => ReturnType<typeof issueRelayToken> };
export class YouTubeTokenProvider {
  private process: TokenProcess | null = null;
  private token: ReturnType<typeof issueRelayToken> | null = null;
  private starting: Promise<TokenProcess> | null = null;
  private cache = new Map<string, string>();
  private deaths: number[] = [];
  private closed = false;
  constructor(private readonly spawn: SpawnTokenProcess, private readonly route: string, private readonly exit: string, private readonly now: () => number = Date.now, private readonly relay: TokenRelay = { start: startRelay, issue: issueRelayToken }) {}
  private async ensure(): Promise<TokenProcess> {
    if (this.closed) throw new Error("YouTube token provider is stopped. Restart the Stack to use it again.");
    if (this.process?.alive()) return this.process;
    if (this.process) { const dead = this.process; this.process = null; const token = this.token; this.token = null; await dead.stop().catch(() => undefined); token?.revoke(); this.deaths = this.deaths.filter((at) => this.now() - at < 60_000); this.deaths.push(this.now()); }
    if (this.deaths.length >= 3) throw new Error("YouTube token provider stopped after repeated crashes. Restart the Stack and check its logs.");
    if (!this.starting) this.starting = (async () => { await this.relay.start(); const token = this.relay.issue({ purpose: "youtube", egress: this.route, background: false }); this.token = token; try { this.process = await this.spawn({ HTTP_PROXY: token.proxyUrl, HTTPS_PROXY: token.proxyUrl, ALL_PROXY: token.proxyUrl, http_proxy: token.proxyUrl, https_proxy: token.proxyUrl, all_proxy: token.proxyUrl, NO_PROXY: "", no_proxy: "" }); return this.process; } catch (error) { token.revoke(); this.token = null; throw error; } })().finally(() => { this.starting = null; });
    return this.starting;
  }
  async mint(videoId: string): Promise<string> { const cached = this.cache.get(videoId); if (cached) { this.cache.delete(videoId); this.cache.set(videoId, cached); return cached; } if (serviceWall().stoppedUntil("youtube", this.exit) !== null) throw new EgressError("service_stopped", { message: "YouTube asked the Stack to stop. Wait before minting another token." }); const proc = await this.ensure(); const value = await proc.mint(videoId); if (!value) throw new Error("YouTube token provider returned an empty token."); this.cache.set(videoId, value); while (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!); return value; }
  invalidate(videoId: string): void { this.cache.delete(videoId); }
  async stop(): Promise<void> { this.closed = true; await this.process?.stop().catch(() => undefined); this.process = null; this.token?.revoke(); this.token = null; this.cache.clear(); }
}
