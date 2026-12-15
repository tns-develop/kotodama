/**
 * 使うほど言葉を覚える（感動 E）の、メインと設定画面で共有する型と処理。
 * 記録と差の取り方は main/term-learning.ts。ここは「候補をどう辞書に入れるか」だけを持つ。
 */
import {
  DICTIONARY_MAX_ENTRIES,
  MISSPELLINGS_MAX,
  entryError,
  type DictionaryEntry
} from './dictionary'

/** AI 補正が同じ直し方をこの回数以上したら、辞書に入れる候補として出す */
export const LEARN_MIN_FIXES = 3

/** 覚えた直し方のうち、辞書に入れる候補 */
export interface LearnedCandidate {
  /** 文字起こしの表記。辞書の「誤りやすい書き方」になる */
  from: string
  /** AI 補正が直した表記。辞書の「書きたい表記」になる */
  to: string
  /** AI 補正がこう直した回数 */
  fixes: number
  /** from が出てきたのに、AI 補正がそのままにした回数（文脈で書き分けている語の目安） */
  kept: number
}

export interface LearningSummary {
  /** 辞書に入れる候補。直した回数の多い順 */
  candidates: LearnedCandidate[]
  /** 記録している直し方の数（候補に満たないもの・外したものを含む） */
  tracked: number
}

/** 英字は大文字小文字を区別しない（辞書の置換が区別しないため） */
function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * 辞書がすでに from を扱っているか（どれかの語の誤りやすい書き方に入っている）。
 * 入っていれば文字起こしの直後に置き換わるので、AI 補正がこの直し方をすることはもうない
 */
export function isCoveredByDictionary(
  candidate: Pick<LearnedCandidate, 'from'>,
  entries: readonly DictionaryEntry[]
): boolean {
  return entries.some((e) => e.misspellings.some((m) => sameText(m, candidate.from)))
}

export type AddLearnedResult =
  | { ok: true; entries: DictionaryEntry[]; /** 既にある語に誤りやすい書き方を足した */ merged: boolean }
  | { ok: false; error: string }

/**
 * 候補を辞書に入れた結果を返す（entries は変えない）。
 * to と同じ表記の語があれば、その語の誤りやすい書き方に from を足す（語の入口は変えない）。
 * なければ「学習」の語として足す。検査は手で登録するときと同じ
 */
export function addLearnedCandidate(
  entries: readonly DictionaryEntry[],
  candidate: Pick<LearnedCandidate, 'from' | 'to'>
): AddLearnedResult {
  const index = entries.findIndex((e) => sameText(e.term, candidate.to))
  if (index >= 0) {
    const entry = entries[index]
    if (entry.misspellings.length >= MISSPELLINGS_MAX) {
      return {
        ok: false,
        error: `「${entry.term}」の誤りやすい書き方は ${MISSPELLINGS_MAX} 個まで登録済みです`
      }
    }
    const updated: DictionaryEntry = { ...entry, misspellings: [...entry.misspellings, candidate.from] }
    const error = entryError(updated, entries.filter((_, i) => i !== index))
    if (error) return { ok: false, error }
    return { ok: true, merged: true, entries: entries.map((e, i) => (i === index ? updated : e)) }
  }
  if (entries.length >= DICTIONARY_MAX_ENTRIES) {
    return { ok: false, error: `辞書に登録できるのは ${DICTIONARY_MAX_ENTRIES} 件までです` }
  }
  const entry: DictionaryEntry = { term: candidate.to, misspellings: [candidate.from], source: 'learned' }
  const error = entryError(entry, entries)
  if (error) return { ok: false, error }
  return { ok: true, merged: false, entries: [...entries, entry] }
}
