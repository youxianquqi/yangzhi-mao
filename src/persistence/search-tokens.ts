const HAN_RUN_PATTERN = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const LATIN_TOKEN_PATTERN = /[a-z0-9]+/gi;
const SHORT_ALNUM_PATTERN = /(?<![\p{L}\p{N}_])[a-z0-9]{1,2}(?![\p{L}\p{N}_])/giu;

export function escapeFtsPhrase(query: string): string {
  return `"${query.replace(/"/g, '""')}"`;
}

function appendHanBigrams(run: string, target: Set<string>): void {
  if (run.length === 1) {
    target.add(run);
    return;
  }
  for (let i = 0; i + 1 < run.length; i++) {
    target.add(run.slice(i, i + 2));
  }
}

export function extractSearchBigrams(text: string): string[] {
  const normalized = text.normalize('NFKC');
  const grams = new Set<string>();
  const hanRuns = normalized.match(HAN_RUN_PATTERN);
  if (hanRuns) {
    for (const run of hanRuns) {
      for (let i = 0; i < run.length; i++) {
        grams.add(run[i]);
        if (i + 1 < run.length) {
          grams.add(run.slice(i, i + 2));
        }
      }
    }
  }
  const shortTokens = normalized.match(SHORT_ALNUM_PATTERN);
  if (shortTokens) {
    for (const token of shortTokens) {
      grams.add(token.toLowerCase());
    }
  }
  return Array.from(grams);
}

export function buildSearchTokens(query: string): { ftsQuery: string | null; bigrams: string[] } {
  const trimmed = query.normalize('NFKC').trim();
  if (!trimmed) return { ftsQuery: null, bigrams: [] };

  const hanRuns = trimmed.match(HAN_RUN_PATTERN) ?? [];
  const hasLongRun = hanRuns.some((r) => r.length >= 3);
  const hasLongLatin = /[a-z0-9]{3,}/i.test(trimmed);
  const ftsQuery = hasLongRun || hasLongLatin || trimmed.length >= 3 ? escapeFtsPhrase(trimmed) : null;

  const bigramSet = new Set<string>();
  for (const run of hanRuns) {
    appendHanBigrams(run, bigramSet);
  }
  const exactShorts = trimmed.match(SHORT_ALNUM_PATTERN);
  if (exactShorts) {
    for (const tok of exactShorts) {
      bigramSet.add(tok.toLowerCase());
    }
  }

  return { ftsQuery, bigrams: Array.from(bigramSet) };
}

export function containsQueryGrams(body: string, queryGrams: readonly string[]): boolean {
  const indexedGrams = new Set(extractSearchBigrams(body));
  return queryGrams.every((gram) => indexedGrams.has(gram));
}

export function extractQuerySearchTerms(query: string): {
  trimmed: string;
  ftsPhrases: string[];
  bigrams: string[];
  substrings: string[];
} {
  const trimmed = query.normalize('NFKC').trim();
  if (!trimmed) {
    return { trimmed: '', ftsPhrases: [], bigrams: [], substrings: [] };
  }

  const ftsSet = new Set<string>();
  const bigramSet = new Set<string>();
  const substringSet = new Set<string>([trimmed.toLowerCase()]);

  const hanRuns = trimmed.match(HAN_RUN_PATTERN) ?? [];
  for (const run of hanRuns) {
    substringSet.add(run);
    if (run.length >= 3) {
      ftsSet.add(escapeFtsPhrase(run));
    }
    appendHanBigrams(run, bigramSet);
  }

  const latinTokens = trimmed.match(LATIN_TOKEN_PATTERN) ?? [];
  for (const tok of latinTokens) {
    const lower = tok.toLowerCase();
    substringSet.add(lower);
    if (lower.length >= 3) {
      ftsSet.add(escapeFtsPhrase(lower));
    } else {
      bigramSet.add(lower);
    }
  }

  if (trimmed.length >= 3) {
    ftsSet.add(escapeFtsPhrase(trimmed));
  }
  for (const gram of extractSearchBigrams(trimmed)) {
    if (gram.length >= 2 || hanRuns.some((r) => r.length === 1 && r === gram)) {
      bigramSet.add(gram);
    }
  }

  return {
    trimmed,
    ftsPhrases: Array.from(ftsSet),
    bigrams: Array.from(bigramSet),
    substrings: Array.from(substringSet).filter((s) => s.length > 0),
  };
}
