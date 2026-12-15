/**
 * 用語辞書。1 件は「書きたい表記」と、任意の「誤りやすい書き方」。
 * 登録した語は 3 か所で使う: 文字起こしのヒント（keywords）、確実な置換（ルール辞書）、LLM 補正・音声編集の用語集。
 *
 * 語の入口は 3 つを想定する（docs/usability-roadmap/04-delight-ideas.md の D・E）。
 * - manual: 設定画面で手で登録した語
 * - learned: 補正の結果から学習し、利用者が承認した語（config に保存する）
 * - project: 前面のプロジェクトから集めた語（config には保存せず、録音開始時に足す）
 */
export type DictionarySource = 'manual' | 'learned' | 'project'

export interface DictionaryEntry {
  /** 書きたい表記。文字起こしのヒントと用語集に使う */
  term: string
  /** 誤りやすい書き方。見つけたら LLM なしで term に置き換える */
  misspellings: string[]
  source: DictionarySource
}

/** 登録できる語の数。文字起こしのヒントは入れすぎると話していない語が出ることがあるため、絞っておく */
export const DICTIONARY_MAX_ENTRIES = 100
/** 表記・誤りやすい書き方の 1 つあたりの長さ */
export const TERM_MAX_CHARS = 40
/** 1 件あたりの誤りやすい書き方の数 */
export const MISSPELLINGS_MAX = 5
/** 誤りやすい書き方の最短。1 文字だと関係ない所まで置き換わる */
export const MISSPELLING_MIN_CHARS = 2

const SOURCES: ReadonlyArray<DictionarySource> = ['manual', 'learned', 'project']

/** Realtime API は keywords にこれらの文字があるとセッションの設定ごと拒否する */
const FORBIDDEN_CHARS = /[<>\r\n]/

/** 誤りやすい書き方の区切り */
const MISSPELLING_SEPARATOR = /[、,，]/

/** まとめて追加の 1 行の区切り（表計算ソフトから貼るとタブになる） */
const BULK_SEPARATOR = /[、,，\t]/

/** API が拒否する文字（< > 改行）を含むか */
export function hasForbiddenChars(text: string): boolean {
  return FORBIDDEN_CHARS.test(text)
}

/** 英字・数字・_。誤りやすい書き方の端がこれなら、前後が同じ種類の文字のときは当たらない */
const ASCII_WORD_CHAR = /[A-Za-z0-9_]/

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 誤りやすい書き方 1 つを探す正規表現（文字列）。大文字小文字を区別しない i フラグと一緒に使う。
 * 英数字・_ の語の途中では当たらない（cube が cubes の中で当たらない）。
 * 置換（post-process.ts）と、学習で「そのままだった回数」を数えるところ（term-learning.ts）で同じ当たり方にする
 */
export function misspellingPattern(misspelling: string): string {
  let pattern = escapeRegExp(misspelling)
  if (ASCII_WORD_CHAR.test(misspelling[0])) pattern = `(?<![A-Za-z0-9_])${pattern}`
  if (ASCII_WORD_CHAR.test(misspelling[misspelling.length - 1])) {
    pattern = `${pattern}(?![A-Za-z0-9_])`
  }
  return pattern
}

/** 重複の判定用。英字は大文字小文字を区別しない（置換も区別しないため） */
function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** 「クベ、キューブ」のような入力を配列にする。空と重複は除く */
export function parseMisspellings(input: string): string[] {
  const out: string[] = []
  for (const part of input.split(MISSPELLING_SEPARATOR)) {
    const text = part.trim()
    if (text && !out.some((m) => sameText(m, text))) out.push(text)
  }
  return out
}

function textError(text: string, what: string): string | null {
  if (!text) return `${what}を入力してください`
  if (hasForbiddenChars(text)) return `${what}に「<」「>」と改行は使えません`
  if (text.length > TERM_MAX_CHARS) return `${what}は ${TERM_MAX_CHARS} 文字までです`
  return null
}

/**
 * 1 件を検査し、問題があればエラー文を返す。others は同じ辞書のほかの語（編集中の語は除いて渡す）。
 * 件数の上限はここでは見ない（編集では増えないため、呼び出し側で見る）。
 */
export function entryError(
  entry: Pick<DictionaryEntry, 'term' | 'misspellings'>,
  others: readonly DictionaryEntry[]
): string | null {
  const { term, misspellings } = entry
  const termErr = textError(term, '表記')
  if (termErr) return termErr
  if (others.some((o) => sameText(o.term, term))) return `「${term}」はもう登録されています`
  const ownerOfTerm = others.find((o) => o.misspellings.some((m) => sameText(m, term)))
  if (ownerOfTerm) return `「${term}」は「${ownerOfTerm.term}」の誤りやすい書き方に登録されています`

  if (misspellings.length > MISSPELLINGS_MAX) {
    return `誤りやすい書き方は ${MISSPELLINGS_MAX} 個までです`
  }
  for (const m of misspellings) {
    const err = textError(m, '誤りやすい書き方')
    if (err) return err
    if (m.length < MISSPELLING_MIN_CHARS) {
      return `誤りやすい書き方は ${MISSPELLING_MIN_CHARS} 文字以上にしてください（「${m}」だと関係ない所まで置き換わります）`
    }
    // 大文字小文字だけ違う書き方（Github → GitHub）は登録できる。まったく同じものは意味がない
    if (m === term) return `「${m}」は書きたい表記と同じです`
    if (others.some((o) => sameText(o.term, m))) return `「${m}」は別の語として登録されています`
    const owner = others.find((o) => o.misspellings.some((x) => sameText(x, m)))
    if (owner) return `「${m}」は「${owner.term}」の誤りやすい書き方に登録されています`
  }
  return null
}

/**
 * config.json から読んだ値を辞書として使える形にする。形の崩れた語・検査に通らない語は落とし、上限で切る。
 * 設定画面は登録時に検査しているので、ここで落ちるのは手で編集した config.json だけ。
 */
export function sanitizeDictionary(value: unknown): DictionaryEntry[] {
  if (!Array.isArray(value)) return []
  const out: DictionaryEntry[] = []
  for (const raw of value) {
    if (out.length >= DICTIONARY_MAX_ENTRIES) break
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const term = typeof r.term === 'string' ? r.term.trim() : ''
    const misspellings = Array.isArray(r.misspellings)
      ? parseMisspellings(r.misspellings.filter((m): m is string => typeof m === 'string').join(','))
      : []
    const source = SOURCES.includes(r.source as DictionarySource)
      ? (r.source as DictionarySource)
      : 'manual'
    const entry: DictionaryEntry = { term, misspellings, source }
    if (entryError(entry, out)) continue
    out.push(entry)
  }
  return out
}

export interface BulkParseResult {
  added: DictionaryEntry[]
  rejected: Array<{ text: string; error: string }>
}

/**
 * まとめて追加の入力（1 行に 1 語、「表記, 誤り1, 誤り2」）を読む。
 * 検査に通った行だけを added に入れ、通らなかった行は元の文とエラー文を返す。
 */
export function parseBulk(text: string, existing: readonly DictionaryEntry[]): BulkParseResult {
  const added: DictionaryEntry[] = []
  const rejected: BulkParseResult['rejected'] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [termPart, ...rest] = trimmed.split(BULK_SEPARATOR)
    const entry: DictionaryEntry = {
      term: termPart.trim(),
      misspellings: parseMisspellings(rest.join(',')),
      source: 'manual'
    }
    if (existing.length + added.length >= DICTIONARY_MAX_ENTRIES) {
      rejected.push({ text: trimmed, error: `登録できるのは ${DICTIONARY_MAX_ENTRIES} 件までです` })
      continue
    }
    const error = entryError(entry, [...existing, ...added])
    if (error) rejected.push({ text: trimmed, error })
    else added.push(entry)
  }
  return { added, rejected }
}
