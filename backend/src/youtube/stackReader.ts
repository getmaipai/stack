// Stack-owned YouTube reader. The reader pins one resolved route for its lifetime and
// sends every library request through the egress door, where the service wall can count it.
import { egressFetch } from "@/egress/door";
import { loadForResolve } from "@/egress/store";
import { resolveEgress } from "@/egress/resolve";
import { DIRECT } from "@/egress/types";
import { serviceWall } from "@/egress/serviceWall/wall";
import { createYouTubeReader } from "./reader";
import { YouTubeReadError } from "./errors";

export function createStackYouTubeReader(options: { egress?: string; background?: boolean } = {}) {
  const chosen = resolveEgress({ ...(options.egress === undefined ? {} : { call: options.egress }), purpose: "youtube", host: "www.youtube.com", ...loadForResolve() }).route;
  const route = chosen === DIRECT ? DIRECT : chosen.name;
  const exit = chosen === DIRECT ? DIRECT : chosen.id;
  const fetcher = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.clone().text();
    try {
      return await egressFetch("youtube", request.url, {
        egress: route,
        method: request.method,
        headers: request.headers,
        ...(body === undefined ? {} : { body }),
        signal: request.signal,
        background: options.background ?? true,
        maxRedirects: 0,
      });
    } catch (error) {
      if (error instanceof YouTubeReadError && (error.kind === "bot_check" || error.kind === "sign_in")) {
        const group = "youtube";
        if (serviceWall().stoppedUntil(group, exit) === null) serviceWall().reportBlock(group, exit, error.kind === "bot_check" ? "bot_check" : "sign_in_wall");
      }
      throw error;
    }
  }) as typeof fetch;
  const reader = createYouTubeReader({ fetch: fetcher });
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) {
      if (error instanceof YouTubeReadError && (error.kind === "bot_check" || error.kind === "sign_in") && serviceWall().stoppedUntil("youtube", exit) === null) {
        serviceWall().reportBlock("youtube", exit, error.kind === "bot_check" ? "bot_check" : "sign_in_wall");
      }
      throw error;
    }
  };
  return Object.assign({
    search: (query: string, read?: Parameters<typeof reader.search>[1]) => guarded(() => reader.search(query, read)),
    video: (id: string, read?: Parameters<typeof reader.video>[1]) => guarded(() => reader.video(id, read)),
    channel: (id: string, read?: Parameters<typeof reader.channel>[1]) => guarded(() => reader.channel(id, read)),
    playlist: (id: string, read?: Parameters<typeof reader.playlist>[1]) => guarded(() => reader.playlist(id, read)),
    comments: (id: string, read?: Parameters<typeof reader.comments>[1]) => guarded(() => reader.comments(id, read)),
    chapters: (id: string, read?: Parameters<typeof reader.chapters>[1]) => guarded(() => reader.chapters(id, read)),
  }, { route });
}
