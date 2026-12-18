// PERCEPT-13: the language of a transcript is read from its words. A small
// self-contained scorer: common words plus letters like ñ ¿ against ã õ ç.
// No dependency, no model call, and it never sees audio.
export type DetectedLanguage = "en" | "es" | "pt" | "und";

/** Words shared by Spanish and Portuguese; they lean toward whichever side
 * the rest of the text points at, so they count for both. */
const SHARED_ES_PT = new Set(["que", "se", "con", "por", "para", "como", "sobre", "entre", "porque", "cuando", "donde", "vamos", "sentido", "parece", "certo"]);
const ES_WORDS = new Set([...SHARED_ES_PT, "el", "los", "las", "un", "una", "del", "al", "en", "la", "este", "esta", "esto", "ese", "esa", "eso", "ya", "hay", "muy", "tambien", "está", "están", "ser", "tierra", "movimiento", "niño", "niños", "playa", "mañana", "noche", "agua", "ahora", "siempre", "nunca", "todo", "todos", "toda", "nada", "gracias", "hola", "cierto", "gente", "mejor", "mucho", "tiempo", "dia", "país", "razón", "acción", "comer", "beber", "hablar", "trabajo", "escuela", "familia", "amigo", "amiga"]);
const PT_WORDS = new Set([...SHARED_ES_PT, "o", "a", "os", "as", "um", "uma", "do", "da", "dos", "das", "no", "na", "nos", "nas", "com", "sem", "esse", "essa", "isso", "isto", "já", "não", "são", "você", "ele", "eles", "também", "porém", "muito", "ainda", "hoje", "manhã", "noite", "água", "terra", "movimento", "criança", "crianças", "praia", "fazer", "percebe", "seu", "sua", "agora", "sempre", "nunca", "tudo", "obrigado", "tempo", "dia", "país", "razão", "ação", "comer", "beber", "falar", "trabalho", "escola", "família", "amigo", "amiga", "então"]);
const EN_WORDS = new Set(["the", "of", "and", "to", "in", "that", "is", "are", "was", "were", "for", "on", "with", "as", "at", "by", "from", "this", "these", "those", "be", "it", "its", "you", "your", "we", "our", "they", "them", "their", "he", "she", "his", "her", "not", "but", "have", "has", "had", "do", "does", "did", "will", "would", "can", "could", "should", "may", "might", "must", "about", "into", "through", "during", "before", "after", "above", "below", "up", "down", "out", "off", "over", "under", "again", "once", "here", "there", "when", "where", "why", "how", "all", "any", "both", "each", "few", "more", "most", "other", "some", "such", "than", "then", "too", "very", "just", "know", "think", "see", "come", "go", "get", "make", "made", "people", "man", "woman", "child", "time", "day", "year", "way", "thing", "world", "life", "said", "says", "seems", "sense", "since", "notice", "movement", "earth", "hello", "thanks", "please", "what", "who", "which", "been", "being", "own", "same", "so"]);

/** Letters that belong to one language and not the others. */
const ES_LETTERS = new Set(["ñ", "¿", "¡"]);
const PT_LETTERS = new Set(["ã", "õ", "ç", "à"]);

const normalize = (word: string) => word.toLowerCase();

/** Reads the language of a body of text from its words and letters. Short or
 * ambiguous text comes back as "und": two distinct matched words are the
 * minimum signal, and a tie between languages stays undecided. */
export function languageOfText(text: string): DetectedLanguage {
  const lowered = text.toLowerCase();
  const tokens = lowered.match(/[a-záéíóúñüãõçàâêôíú]+/g) ?? [];
  if (!tokens.length) return "und";
  const scores: Record<"en" | "es" | "pt", number> = { en: 0, es: 0, pt: 0 };
  const seen = new Set<string>();
  for (const token of tokens) {
    const word = normalize(token);
    if (seen.has(word)) continue;
    seen.add(word);
    if (EN_WORDS.has(word)) scores.en += 1;
    if (ES_WORDS.has(word)) scores.es += 1;
    if (PT_WORDS.has(word)) scores.pt += 1;
  }
  for (const letter of lowered) {
    if (ES_LETTERS.has(letter)) scores.es += 1;
    if (PT_LETTERS.has(letter)) scores.pt += 1;
  }
  // Two distinct matched words is the floor; anything less is a guess.
  if (seen.size < 2 && scores.en + scores.es + scores.pt < 2) return "und";
  const ranked = (Object.entries(scores) as Array<[DetectedLanguage, number]>).filter(([, score]) => score > 0).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return "und";
  const [best, bestScore] = ranked[0]!;
  const next = ranked[1]?.[1] ?? 0;
  if (bestScore === next) return "und";
  return best;
}

/** How sure the reading of `languageOfText` is, from 0 to 1: the share of the matched evidence that points at the winner, times how much
 * evidence there is (four distinct words or letters is full weight). A score from word counts, not a calibrated probability; 0 when "und". */
export function languageConfidenceOfText(text: string): number {
  const language = languageOfText(text);
  if (language === "und") return 0;
  const lowered = text.toLowerCase();
  const scores: Record<"en" | "es" | "pt", number> = { en: 0, es: 0, pt: 0 };
  const seen = new Set<string>();
  for (const token of lowered.match(/[a-záéíóúñüãõçàâêôíú]+/g) ?? []) {
    if (seen.has(token)) continue;
    seen.add(token);
    if (EN_WORDS.has(token)) scores.en += 1;
    if (ES_WORDS.has(token)) scores.es += 1;
    if (PT_WORDS.has(token)) scores.pt += 1;
  }
  for (const letter of lowered) {
    if (ES_LETTERS.has(letter)) scores.es += 1;
    if (PT_LETTERS.has(letter)) scores.pt += 1;
  }
  const best = scores[language];
  const total = scores.en + scores.es + scores.pt;
  return Math.round((best / total) * Math.min(1, best / 4) * 100) / 100;
}

/** The language tags a recording may ask for. Parakeet v2 speaks English
 * only; v3 adds Spanish and Portuguese, including their regional tags. */
export function recordingLanguages(multilingual: boolean): string[] {
  return multilingual ? ["en", "en-US", "en-GB", "English", "es", "es-419", "pt", "pt-BR"] : ["en", "en-US", "en-GB", "English"];
}
