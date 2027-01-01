import { Innertube, ClientType } from 'youtubei.js';

/** The one client setting. Search and channel pages need the full web client. */
export const DEFAULT_CLIENT = ClientType.WEB;
/** A child's video read. Made-for-kids videos fail on the token-free clients; unproven against the service. */
export const KIDS_CLIENT = ClientType.WEB_EMBEDDED;
export type ReaderFetch = typeof fetch;
export async function createClient(fetch: ReaderFetch, clientName: string, safety = false): Promise<Innertube> {
  return Innertube.create({ fetch: fetch as any, client_type: clientName as any, retrieve_player: false, retrieve_innertube_config: false, generate_session_locally: true, enable_session_cache: false, enable_safety_mode: safety });
}
