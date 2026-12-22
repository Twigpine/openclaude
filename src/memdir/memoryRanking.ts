/**
 * Relevance ranking for memory search.
 *
 * Queries are whole user messages, so most of their words say nothing about
 * which memory matters. Orama's default scoring counts every word and matches
 * by prefix ("a" matches every word that starts with "a"), which ranked
 * unrelated memories above the right one. This ranking drops common words,
 * matches whole words after light stemming, weighs rare words more, and weighs
 * the title and description more than the body.
 */

export interface RankableMemory {
  /** Path relative to the memory directory; folder names are searchable. */
  path: string
  title: string
  description: string
  content: string
}

/** A match in the title or description counts this many times a body match. */
const HEADLINE_WEIGHT = 3
/** Hits scoring below this share of the best hit are dropped. */
const MIN_SHARE_OF_TOP_SCORE = 0.15

// "go", "c" and "r" are left out on purpose: they are programming languages.
// Inflected forms are listed because queries are checked before stemming:
// comparing stems instead would also drop "news", which shares one with "new".
const COMMON_WORDS = new Set(
  (
    'a about after again all also am an and any are as at be been before but by can could did do does doing done ' +
    'for from get give had has have he her here him his how if in into is it its just let like make many may ' +
    'me more most much must my need new no not now of off on one only or other our out over please same she ' +
    'should show so some something such take than thank thanks that the their them then there these they thing ' +
    'this those to too up us use very want was way we were what when where which while who why will with would ' +
    'yes you your ' +
    'gets getting gives giving given gave lets likes liked makes making made needs needed needing ones others ' +
    'shows showed showing shown takes taking taken took thanked thanking things uses used using wants wanted wanting ways ' +
    'aren couldn didn doesn don hadn hasn haven i isn shouldn wasn weren won wouldn'
  ).split(' '),
)

function splitWords(text: string): string[] {
  return text
    .toLowerCase()
    // "that's" -> "that", "don't" -> "don", so no stray letters are left over
    .replace(/['’](?:s|t|d|m|ll|re|ve)(?![\p{L}\p{N}])/gu, '')
    // Splitting on punctuation would turn C++, C# and F# into bare letters
    .replace(/(?<![\p{L}\p{N}])c\+\+/gu, 'cplusplus')
    .replace(/(?<![\p{L}\p{N}])([cf])#/gu, '$1sharp')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

/**
 * Folds plural and verb endings so "invoices" and "retrying" match "invoice"
 * and "retry". The result is only a comparison key, not a dictionary word.
 */
function stem(word: string): string {
  if (word.length <= 3 || /\d/.test(word)) return word
  let base = word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word
  const verb = /^(.{3,})(?:ing|ed)$/.exec(base)
  if (verb) {
    base = verb[1]!
    // "running" -> "runn" -> "run", but "adding" -> "add"
    if (base.length > 3 && /([^aeiouls])\1$/.test(base)) base = base.slice(0, -1)
  }
  if (base.length <= 3) return base
  return base.replace(/(?:ie|y)$/, 'i').replace(/e$/, '')
}

/** The distinct meaningful words of a query; empty when it has none. */
export function getQueryTerms(query: string): string[] {
  const words = splitWords(query).filter(word => !COMMON_WORDS.has(word))
  return [...new Set(words.map(stem))]
}

interface MemoryWords {
  headline: Set<string>
  body: Set<string>
}

// Keyed by the indexed document, so entries go away with the index they
// belong to and a warm search does not split every memory again.
const wordsCache = new WeakMap<RankableMemory, MemoryWords>()

function getMemoryWords(memory: RankableMemory): MemoryWords {
  let words = wordsCache.get(memory)
  if (!words) {
    words = {
      headline: new Set(splitWords(`${memory.title} ${memory.description}`).map(stem)),
      body: new Set(splitWords(`${memory.path.replace(/\.md$/, '')} ${memory.content}`).map(stem)),
    }
    wordsCache.set(memory, words)
  }
  return words
}

/**
 * Orders memories by relevance to the query, best first. Returns nothing when
 * the query has no meaningful words or no memory contains any of them.
 */
export function rankMemories<T extends RankableMemory>(
  query: string,
  memories: readonly T[],
  limit: number,
): Array<{ memory: T; score: number }> {
  const terms = getQueryTerms(query)
  if (terms.length === 0) return []

  const scores = new Array<number>(memories.length).fill(0)
  const words = memories.map(getMemoryWords)
  const weights = new Array<number>(memories.length)
  for (const term of terms) {
    let matches = 0
    for (let i = 0; i < words.length; i++) {
      const { headline, body } = words[i]!
      weights[i] = headline.has(term) ? HEADLINE_WEIGHT : body.has(term) ? 1 : 0
      if (weights[i]! > 0) matches++
    }
    const rarity = Math.log(1 + (memories.length - matches + 0.5) / (matches + 0.5))
    for (let i = 0; i < words.length; i++) scores[i]! += weights[i]! * rarity
  }

  const ranked = memories
    .map((memory, i) => ({ memory, score: scores[i]! }))
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score)
  const cutoff = (ranked[0]?.score ?? 0) * MIN_SHARE_OF_TOP_SCORE
  return ranked.filter(hit => hit.score >= cutoff).slice(0, limit)
}
