// BROWSER-07: named browser profiles. A profile is the sign-in state of a hosted browser session (cookies and the
// localStorage of the sites visited), read through the debugging pipe at close, encrypted with lib/secrets and kept as one
// row in stack.db. No browser profile folder is kept: a machine always starts empty and the state is loaded into it.
// A profile has an opaque name; who it belongs to is Home's record. Rows live in stack.db, which a backup already holds.
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { browserProfiles } from "@/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/secrets";

/** A profile is capped at 5 MB of state (plaintext JSON); local storage is dropped before cookies when it is over. */
export const PROFILE_MAX_BYTES = 5 * 1024 * 1024;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const PROFILE_NAME_MESSAGE = "A profile name is 2 to 40 lowercase letters, digits or dashes, starting with a letter or digit.";

export const isProfileName = (name: string): boolean => NAME_PATTERN.test(name);

export interface ProfileState {
  v: 1;
  /** CDP cookie objects, as `Storage.getCookies` returns them (session cookies included: a sign-in is often one). */
  cookies: Array<Record<string, unknown>>;
  /** localStorage by origin. */
  local: Record<string, Record<string, string>>;
}

export interface ProfileInfo { name: string; bytes: number; created_at: string; updated_at: string }

export class ProfileError extends Error {
  constructor(readonly code: "profile_in_use" | "not_found" | "bad_request", message: string, readonly status: 400 | 404 | 409) { super(message); }
}

/** Drops local storage, then (still over) refuses, so a heavy site cannot grow a profile without bound. Returns the JSON to keep, or null. */
export function fitProfile(state: ProfileState, max = PROFILE_MAX_BYTES): { json: string; droppedLocal: boolean } | null {
  let json = JSON.stringify(state);
  if (Buffer.byteLength(json) <= max) return { json, droppedLocal: false };
  json = JSON.stringify({ ...state, local: {} });
  return Buffer.byteLength(json) <= max ? { json, droppedLocal: true } : null;
}

export function saveProfile(name: string, state: ProfileState, now: () => number = Date.now): { saved: boolean; droppedLocal: boolean } {
  const fitted = fitProfile(state);
  if (fitted === null) return { saved: false, droppedLocal: false };
  const stamp = new Date(now()).toISOString();
  const cipher = encryptSecret(fitted.json);
  const existing = db.select().from(browserProfiles).where(eq(browserProfiles.name, name)).get();
  if (existing) db.update(browserProfiles).set({ cipher, bytes: Buffer.byteLength(fitted.json), updatedAt: stamp }).where(eq(browserProfiles.name, name)).run();
  else db.insert(browserProfiles).values({ name, cipher, bytes: Buffer.byteLength(fitted.json), createdAt: stamp, updatedAt: stamp }).run();
  return { saved: true, droppedLocal: fitted.droppedLocal };
}

/** The saved state, or null for a new name. A row that cannot be decrypted is treated as empty, never as a crash at session start. */
export function loadProfile(name: string): ProfileState | null {
  const row = db.select().from(browserProfiles).where(eq(browserProfiles.name, name)).get();
  if (!row) return null;
  try {
    const parsed = JSON.parse(decryptSecret(row.cipher)) as ProfileState;
    return parsed.v === 1 && Array.isArray(parsed.cookies) ? parsed : null;
  } catch { return null; }
}

export function listProfiles(): ProfileInfo[] {
  return db.select().from(browserProfiles).all().map((row) => ({ name: row.name, bytes: row.bytes, created_at: row.createdAt, updated_at: row.updatedAt }));
}

export function deleteProfile(name: string): boolean {
  const existed = db.select().from(browserProfiles).where(eq(browserProfiles.name, name)).get() !== undefined;
  db.delete(browserProfiles).where(eq(browserProfiles.name, name)).run();
  return existed;
}
