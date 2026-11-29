// Byte-level BPE tokenizer for SponsorSieve (a ModernBERT tokenizer.json), read at run time from the installed part.
// Reproduces what the Python `tokenizers` library does for this file: NFC, added tokens split out first, the GPT-2
// pre-tokenizer pattern, byte-to-unicode mapping, then BPE merges by rank. Special tokens are not added here; the
// caller wraps each window in [CLS] and [SEP] itself.

interface TokenizerJson {
  added_tokens: Array<{ id: number; content: string; special: boolean }>;
  model: { vocab: Record<string, number>; merges: Array<string | [string, string]> };
}

// GPT-2 pre-tokenizer pattern (the `ByteLevel` pre-tokenizer with use_regex).
const PRE = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;

function byteToUnicode(): string[] {
  const keep: number[] = [];
  for (let b = 33; b <= 126; b++) keep.push(b);
  for (let b = 161; b <= 172; b++) keep.push(b);
  for (let b = 174; b <= 255; b++) keep.push(b);
  const table: string[] = new Array(256);
  let extra = 0;
  for (let b = 0; b < 256; b++) {
    if (keep.includes(b)) table[b] = String.fromCodePoint(b);
    else table[b] = String.fromCodePoint(256 + extra++);
  }
  return table;
}
const BYTE_CHARS = byteToUnicode();
const encoder = new TextEncoder();

export class BpeTokenizer {
  private readonly vocab: Map<string, number>;
  private readonly ranks = new Map<string, number>();
  private readonly added: Array<{ id: number; content: string }>;
  private readonly cache = new Map<string, number[]>();

  constructor(json: TokenizerJson) {
    this.vocab = new Map(Object.entries(json.model.vocab));
    json.model.merges.forEach((merge, rank) => {
      const [a, b] = typeof merge === "string" ? merge.split(" ") as [string, string] : merge;
      this.ranks.set(`${a} ${b}`, rank);
    });
    // Longest content first so the longest match wins; special tokens (CLS, SEP, PAD) are never read out of plain text.
    this.added = json.added_tokens.filter((t) => !t.special).map((t) => ({ id: t.id, content: t.content })).sort((x, y) => y.content.length - x.content.length);
  }

  static fromText(text: string): BpeTokenizer {
    return new BpeTokenizer(JSON.parse(text) as TokenizerJson);
  }

  private bpe(word: string): number[] {
    const hit = this.cache.get(word);
    if (hit) return hit;
    let parts = Array.from(word);
    while (parts.length > 1) {
      let best = -1;
      let bestRank = Infinity;
      for (let i = 0; i < parts.length - 1; i++) {
        const rank = this.ranks.get(`${parts[i]} ${parts[i + 1]}`);
        if (rank !== undefined && rank < bestRank) { bestRank = rank; best = i; }
      }
      if (best < 0) break;
      parts = [...parts.slice(0, best), parts[best]! + parts[best + 1]!, ...parts.slice(best + 2)];
    }
    const ids = parts.map((p) => this.vocab.get(p)).filter((id): id is number => id !== undefined);
    if (this.cache.size < 50_000) this.cache.set(word, ids);
    return ids;
  }

  private encodePlain(text: string): number[] {
    const out: number[] = [];
    for (const match of text.matchAll(PRE)) {
      const mapped = Array.from(encoder.encode(match[0]), (b) => BYTE_CHARS[b]!).join("");
      out.push(...this.bpe(mapped));
    }
    return out;
  }

  /** Token ids for `text` without special tokens. */
  encode(text: string): number[] {
    const normalized = text.normalize("NFC");
    const out: number[] = [];
    let rest = normalized;
    while (rest.length) {
      // Earliest added-token match, longest on a tie.
      let at = -1;
      let hit: { id: number; content: string } | null = null;
      for (const token of this.added) {
        const i = rest.indexOf(token.content);
        if (i >= 0 && (at < 0 || i < at)) { at = i; hit = token; }
      }
      if (!hit) { out.push(...this.encodePlain(rest)); break; }
      if (at > 0) out.push(...this.encodePlain(rest.slice(0, at)));
      out.push(hit.id);
      rest = rest.slice(at + hit.content.length);
    }
    return out;
  }
}
