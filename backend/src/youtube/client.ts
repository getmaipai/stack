import { Innertube, ClientType } from 'youtubei.js';

export const PLAYER_LADDER = {
  library: { adult: ClientType.WEB, child: ClientType.WEB_EMBEDDED },
  backup: { adult: ["visionos", "web", "web_embedded"], child: ["web_embedded"] },
} as const;

/** The one client setting. Search and channel pages need the full web client. */
export const DEFAULT_CLIENT = PLAYER_LADDER.library.adult;
/** A child's video read. Made-for-kids videos fail on the token-free clients; unproven against the service. */
export const KIDS_CLIENT = PLAYER_LADDER.library.child;
export type ReaderFetch = typeof fetch;
export async function createClient(fetch: ReaderFetch, clientName: string, safety = false): Promise<Innertube> {
  return Innertube.create({ fetch: fetch as any, client_type: clientName as any, retrieve_player: false, retrieve_innertube_config: false, generate_session_locally: true, enable_session_cache: false, enable_safety_mode: safety });
}
