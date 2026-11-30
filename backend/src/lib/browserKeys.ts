// A person's key press reaches the hosted Chromium with its modifier keys (Ctrl, Alt, Shift, Meta), so select all, undo, word-wise
// delete and Shift+Arrow work. The page sends the held modifiers as one number (alt 1, ctrl 2, meta 4, shift 8, the same bits CDP uses)
// on each press; this holds exactly those modifiers for the press and lets them go after the release, so a lost key-up can never leave
// Ctrl stuck on for the next click. The machine is Linux: a Mac page has already turned Cmd into Ctrl before sending.
import type { KeyInput } from "@/lib/browserSessions";

export interface KeyboardLike {
  down(key: string, options?: { text?: string }): Promise<void>;
  up(key: string): Promise<void>;
  sendCharacter(text: string): Promise<void>;
}

export const MODS = [["Alt", 1], ["Control", 2], ["Meta", 4], ["Shift", 8]] as const;

export function createKeyDriver(keyboard: KeyboardLike): (e: KeyInput) => Promise<void> {
  const held = new Set<string>();
  const sync = async (mods: number): Promise<void> => {
    for (const [name, bit] of MODS) {
      const want = (mods & bit) !== 0;
      if (want && !held.has(name)) { held.add(name); await keyboard.down(name); }
      else if (!want && held.has(name)) { held.delete(name); await keyboard.up(name); }
    }
  };
  return async (e) => {
    if (e.type === "char") { await keyboard.sendCharacter(e.text ?? e.key); return; }
    const mods = e.mods ?? 0;
    // A letter with Ctrl or Alt held is the key itself, never shifted text: send the lower-case name and let Shift be the modifier.
    const key = e.key.length === 1 && (mods & 3) !== 0 && (mods & 8) !== 0 ? e.key.toLowerCase() : e.key;
    if (e.type === "down") {
      await sync(mods);
      await keyboard.down(key, e.text === undefined ? undefined : { text: e.text });
    } else {
      await keyboard.up(key);
      await sync(0);
    }
  };
}
