/**
 * Concise Chinese + English stopword filter for probe query terms.
 * Chinese bigrams are an explicit particle-only list: never derived by
 * combining single-char stopwords (that would drop real words like 地下/得到).
 */

const STOP_TERMS: Readonly<Record<string, true>> = {
  // Chinese single-character function words.
  '的': true, '了': true, '在': true, '是': true, '和': true, '有': true, '不': true,
  '这': true, '那': true, '一': true, '个': true, '吗': true, '呢': true, '啊': true,
  '与': true, '及': true, '等': true, '就': true, '都': true, '而': true, '也': true,
  '把': true, '被': true, '让': true, '给': true, '对': true, '从': true, '到': true,
  '地': true, '得': true, '着': true, '过': true, '之': true, '其': true, '或': true,
  '以': true, '为': true, '于': true, '上': true, '下': true, '中': true, '里': true,
  '我': true, '你': true, '他': true, '她': true, '它': true, '们': true,
  // English function words.
  'the': true, 'is': true, 'of': true, 'to': true, 'in': true, 'and': true, 'or': true,
  'a': true, 'an': true, 'for': true, 'on': true, 'with': true, 'at': true, 'by': true,
  'from': true, 'as': true, 'be': true, 'are': true, 'was': true, 'were': true,
  'it': true, 'this': true, 'that': true, 'these': true, 'those': true
}

const STOP_BIGRAMS: Readonly<Record<string, true>> = {
  '在的': true, '的是': true, '了吗': true, '的了': true, '了的': true, '的呢': true,
  '的啊': true, '和的': true, '了在': true, '的吗': true, '了呢': true
}

/** True for a stop term, including explicit Chinese particle bigrams. */
export function isStopTerm(term: string): boolean {
  return STOP_TERMS[term] === true || STOP_BIGRAMS[term] === true
}

export function filterStopTerms(terms: readonly string[]): string[] {
  return terms.filter((term) => !isStopTerm(term))
}
