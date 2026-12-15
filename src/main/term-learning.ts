/**
 * 使うほど言葉を覚える（感動 E）。
 *
 * AI 補正にかけた文と補正後の文の差を区間ごとに取り、短い語の直し方（例: クベ → kube）と回数を記録する。
 * 同じ直し方が LEARN_MIN_FIXES 回たまったら、設定画面の「辞書」に候補として出す。
 *
 * - 記録するのは直し方の組・回数・最後に直した日だけ。文そのものは残さない
 * - 辞書には入れない。設定画面で利用者が「辞書に入れる」を押したものだけが入る
 * - 「そのままだった回数」も数える。元の表記が出てきたのに AI 補正が直さなかった回数で、
 *   文脈で書き分けている語（以降 / 移行 など）を、必ず置き換える辞書に入れてしまわないための目安
 * - 記録は userData/learned-terms.json（録音のたびに書くので config.json とは分ける）
 */
import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MISSPELLING_MIN_CHARS,
  TERM_MAX_CHARS,
  hasForbiddenChars,
  misspellingPattern,
  type DictionaryEntry
} from '@shared/dictionary'
import {
  LEARN_MIN_FIXES,
  isCoveredByDictionary,
  type LearningSummary
} from '@shared/learning'

/** 1 区間の、AI 補正にかけた文（ルール辞書の置換後）と補正後の文 */
export interface CorrectionSample {
  input: string
  output: string
}

/** 文から切り出した直し方 */
export interface TermFix {
  from: string
  to: string
}

/** 記録している直し方 */
export interface PairRecord {
  from: string
  to: string
  /** AI 補正がこう直した回数 */
  fixes: number
  /** from が出てきたのに AI 補正がそのままにした回数 */
  kept: number
  /** 最後に直した日（YYYY-MM-DD）。記録が上限を超えたら、回数が少なく古いものから消す */
  lastFixed: string
  /** 利用者が候補から外した。もう候補に出さない */
  dismissed: boolean
}

/** 覚える直し方の、元の表記の長さの上限。言い回しの変更を拾わないよう、短い語だけにする */
const FROM_MAX_CHARS = 15
/** 差を取る表の大きさの上限（文字数の積）。超える長い区間からは覚えない */
const MAX_ALIGN_CELLS = 250_000
/** 記録しておく直し方の数 */
const MAX_PAIRS = 300
/** 設定画面に出す候補の数 */
const MAX_CANDIDATES = 30
/** 回数の上限（手で書き換えたファイルの値で表示が崩れないように） */
const MAX_COUNT = 99_999
const STORE_VERSION = 1

// --- 差の取り方 ---

const ASCII_WORD = /^[A-Za-z0-9_]$/
/** 英字の語の中にある「.」「-」（Next.js、kube-proxy）。語の外側の端には含めない */
const ASCII_JOINER = /^[.-]$/
const KATAKANA = /^[ァ-ヺー]$/
const HIRAGANA = /[ぁ-ゖゝゞ]/
/** 句読点・括弧・引用符を含む差は、語ではなく文の直しとみなす */
const PUNCTUATION = /[、。，．,!?！？「」『』（）()［］[\]{}【】〈〉《》"'“”‘’…:;：；\t]/
/** 数字だけへの直し（十五 → 15）は、語ではなく書式の直しとみなす */
const NUMBER_ONLY = /^[\d０-９\s.,:/%-]+$/

type CharClass = 'ascii' | 'katakana' | null

function charClass(ch: string | undefined): CharClass {
  if (!ch) return null
  if (ASCII_WORD.test(ch) || ASCII_JOINER.test(ch)) return 'ascii'
  if (KATAKANA.test(ch)) return 'katakana'
  return null
}

interface SameItem {
  kind: 'same'
  ch: string
  /** 隣の差に取り込んだ（TypeScript の Script のように、直した語の一部） */
  absorbed: boolean
}

interface DiffItem {
  kind: 'diff'
  from: string
  to: string
}

type Item = SameItem | DiffItem

/**
 * 文字単位の差（最長共通部分列）。同じ文字と、続けて変わった部分（差）の並びを返す。
 * 長すぎる区間は null（表が大きくなりすぎる）
 */
function diffItems(input: readonly string[], output: readonly string[]): Item[] | null {
  const n = input.length
  const m = output.length
  if ((n + 1) * (m + 1) > MAX_ALIGN_CELLS) return null
  const w = m + 1
  // 共通部分列の長さは短いほうの文字数（500 未満）を超えないので 16 bit で足りる
  const lcs = new Uint16Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        input[i] === output[j]
          ? lcs[(i + 1) * w + j + 1] + 1
          : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }
  const items: Item[] = []
  let from = ''
  let to = ''
  const flush = (): void => {
    if (!from && !to) return
    items.push({ kind: 'diff', from, to })
    from = ''
    to = ''
  }
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && input[i] === output[j]) {
      flush()
      items.push({ kind: 'same', ch: input[i], absorbed: false })
      i++
      j++
    } else if (j >= m || (i < n && lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
      from += input[i++]
    } else {
      to += output[j++]
    }
  }
  flush()
  return items
}

/**
 * 差の端が英字・カタカナで、隣の同じ文字も同じ種類なら、語の続きとして差に取り込む。
 * 「タイプScript → TypeScript」の差は「タイプ → Type」だけなので、Script まで含めて 1 語にする。
 * 漢字・ひらがなは語の切れ目が分からないので取り込まない
 */
function absorbWordParts(items: Item[]): void {
  items.forEach((item, k) => {
    if (item.kind !== 'diff') return
    const toChars = Array.from(item.to)
    const fromChars = Array.from(item.from)
    // 直した後の表記の端で決める（削除だけの差は元の表記の端）
    const first = toChars[0] ?? fromChars[0]
    const last = toChars[toChars.length - 1] ?? fromChars[fromChars.length - 1]
    extendInto(items, k, -1, charClass(first))
    extendInto(items, k, 1, charClass(last))
  })
}

function extendInto(items: Item[], k: number, step: 1 | -1, cls: CharClass): void {
  if (!cls) return
  const taken: SameItem[] = []
  for (let j = k + step; j >= 0 && j < items.length; j += step) {
    const item = items[j]
    if (item.kind !== 'same' || charClass(item.ch) !== cls) break
    taken.push(item)
  }
  // 文末の「kube.」の「.」は語に含めない
  while (taken.length && ASCII_JOINER.test(taken[taken.length - 1].ch)) taken.pop()
  for (const item of taken) item.absorbed = true
}

/** 差の 1 か所を、覚える直し方として使えるか確かめる。使えなければ null */
function toTermFix(rawFrom: string, rawTo: string): TermFix | null {
  const from = rawFrom.trim()
  const to = rawTo.trim()
  if (from.length < MISSPELLING_MIN_CHARS || from.length > FROM_MAX_CHARS) return null
  if (!to || to.length > TERM_MAX_CHARS) return null
  if (from === to) return null
  // @ で始まるのはファイル参照（@src/main/recording.ts。感動 D）で、辞書の語ではない
  if (to.startsWith('@')) return null
  if (hasForbiddenChars(from) || hasForbiddenChars(to)) return null
  if (PUNCTUATION.test(from) || PUNCTUATION.test(to)) return null
  // 語の表記はひらがなを含まないことが多い。含むのは言い回しの直し（だけど → ですが）
  if (HIRAGANA.test(to)) return null
  if (NUMBER_ONLY.test(to)) return null
  return { from, to }
}

/** 差の並びから直し方を集める。削除だけの差（フィラーを消したなど）は覚えない */
function collectFixes(items: readonly Item[]): TermFix[] {
  const fixes: TermFix[] = []
  let from = ''
  let to = ''
  let inGroup = false
  let wrote = false
  const close = (): void => {
    if (inGroup && wrote) {
      const fix = toTermFix(from, to)
      if (fix) fixes.push(fix)
    }
    from = ''
    to = ''
    inGroup = false
    wrote = false
  }
  for (const item of items) {
    if (item.kind === 'same' && !item.absorbed) {
      close()
      continue
    }
    inGroup = true
    if (item.kind === 'same') {
      from += item.ch
      to += item.ch
    } else {
      from += item.from
      to += item.to
      if (item.to) wrote = true
    }
  }
  close()
  return fixes
}

/** input の UTF-16 の位置ごとに、補正の前後で変わらなかったか（差にも取り込まれていないか） */
function unchangedMask(items: readonly Item[]): boolean[] {
  const mask: boolean[] = []
  for (const item of items) {
    const text = item.kind === 'same' ? item.ch : item.from
    const unchanged = item.kind === 'same' && !item.absorbed
    for (let u = 0; u < text.length; u++) mask.push(unchanged)
  }
  return mask
}

interface Analysis {
  fixes: TermFix[]
  /** input の位置ごとの「変わらなかったか」。null なら区間全体が変わらなかった */
  unchanged: boolean[] | null
}

/** 1 区間の補正の前後を比べる。差を取れない長い区間は null */
function analyze(input: string, output: string): Analysis | null {
  if (input === output) return { fixes: [], unchanged: null }
  const items = diffItems(Array.from(input), Array.from(output))
  if (!items) return null
  absorbWordParts(items)
  return { fixes: collectFixes(items), unchanged: unchangedMask(items) }
}

/** 1 区間の補正の前後から、直し方を切り出す。差を取れない長い区間は null */
export function extractFixes(input: string, output: string): TermFix[] | null {
  return analyze(input, output)?.fixes ?? null
}

// --- 記録 ---

function pairKey(from: string, to: string): string {
  // 辞書の置換は大文字小文字を区別しないので、元の表記は区別せずにまとめる
  return `${from.toLowerCase()}\u0000${to}`
}

function clampCount(value: number): number {
  return Math.min(MAX_COUNT, value)
}

export class TermLearner {
  private readonly pairs = new Map<string, PairRecord>()
  private readonly patterns = new Map<string, RegExp>()

  constructor(records: readonly PairRecord[] = []) {
    for (const record of records) this.pairs.set(pairKey(record.from, record.to), { ...record })
  }

  get size(): number {
    return this.pairs.size
  }

  /** 1 回の録音の区間から直し方を覚える。skip が true を返す直し方は覚えない。見つけた直し方の数を返す */
  observe(samples: readonly CorrectionSample[], today: string, skip?: (fix: TermFix) => boolean): number {
    let found = 0
    for (const { input, output } of samples) {
      const analysis = analyze(input, output)
      if (!analysis) continue
      for (const fix of analysis.fixes) {
        if (skip?.(fix)) continue
        const key = pairKey(fix.from, fix.to)
        const record = this.pairs.get(key)
        if (record) {
          record.fixes = clampCount(record.fixes + 1)
          record.lastFixed = today
        } else {
          this.pairs.set(key, { ...fix, fixes: 1, kept: 0, lastFixed: today, dismissed: false })
        }
        found++
      }
      this.countKept(input, analysis.unchanged)
    }
    this.prune()
    return found
  }

  /** 辞書に入れる候補。辞書がすでに扱っている元の表記は除く */
  summary(dictionary: readonly DictionaryEntry[]): LearningSummary {
    const candidates = [...this.pairs.values()]
      .filter(
        (r) =>
          !r.dismissed &&
          r.fixes >= LEARN_MIN_FIXES &&
          // 直さなかったほうが多い語は、文脈で書き分けている
          r.kept < r.fixes &&
          !isCoveredByDictionary(r, dictionary)
      )
      .sort((a, b) => b.fixes - a.fixes || b.lastFixed.localeCompare(a.lastFixed))
      .slice(0, MAX_CANDIDATES)
      .map(({ from, to, fixes, kept }) => ({ from, to, fixes, kept }))
    return { candidates, tracked: this.pairs.size }
  }

  /** 候補から外す。記録は残し、もう候補に出さない */
  dismiss(from: string, to: string): boolean {
    const record = this.pairs.get(pairKey(from, to))
    if (!record || record.dismissed) return false
    record.dismissed = true
    return true
  }

  /** 辞書が扱うようになった直し方の記録を消す（辞書に入れて保存したとき） */
  forgetCovered(dictionary: readonly DictionaryEntry[]): boolean {
    let changed = false
    for (const [key, record] of this.pairs) {
      if (!isCoveredByDictionary(record, dictionary)) continue
      this.pairs.delete(key)
      changed = true
    }
    return changed
  }

  clear(): void {
    this.pairs.clear()
  }

  toJSON(): { version: number; pairs: PairRecord[] } {
    return { version: STORE_VERSION, pairs: [...this.pairs.values()] }
  }

  /** 元の表記が、補正の前後で変わらずに残っていた回数を数える。mask が null なら区間全体が変わらなかった */
  private countKept(input: string, mask: readonly boolean[] | null): void {
    for (const record of this.pairs.values()) {
      if (record.dismissed) continue
      for (const match of input.matchAll(this.patternFor(record.from))) {
        const start = match.index ?? 0
        const end = start + match[0].length
        if (!mask || mask.slice(start, end).every(Boolean)) record.kept = clampCount(record.kept + 1)
      }
    }
  }

  /** 辞書の置換と同じ当たり方（大文字小文字を区別しない・英数字の語の途中では当たらない） */
  private patternFor(from: string): RegExp {
    const key = from.toLowerCase()
    let pattern = this.patterns.get(key)
    if (!pattern) {
      pattern = new RegExp(misspellingPattern(key), 'giu')
      this.patterns.set(key, pattern)
    }
    return pattern
  }

  /** 上限を超えたら、直した回数が少なく、古いものから消す */
  private prune(): void {
    if (this.pairs.size <= MAX_PAIRS) return
    const order = [...this.pairs.entries()].sort(
      ([, a], [, b]) => a.fixes - b.fixes || a.lastFixed.localeCompare(b.lastFixed)
    )
    for (const [key] of order.slice(0, this.pairs.size - MAX_PAIRS)) this.pairs.delete(key)
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? clampCount(Math.floor(value))
    : 0
}

/** ファイルから読んだ値を記録として使える形にする。形の崩れた記録は落とす */
export function sanitizeRecords(value: unknown): PairRecord[] {
  if (!Array.isArray(value)) return []
  const out = new Map<string, PairRecord>()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    if (typeof r.from !== 'string' || typeof r.to !== 'string') continue
    const fix = toTermFix(r.from, r.to)
    if (!fix) continue
    const fixes = count(r.fixes)
    if (fixes < 1) continue
    const key = pairKey(fix.from, fix.to)
    if (out.has(key)) continue
    out.set(key, {
      ...fix,
      fixes,
      kept: count(r.kept),
      lastFixed: typeof r.lastFixed === 'string' && DATE.test(r.lastFixed) ? r.lastFixed : '',
      dismissed: r.dismissed === true
    })
    if (out.size >= MAX_PAIRS) break
  }
  return [...out.values()]
}

// --- 保存（main プロセスだけが書く） ---

let learner: TermLearner | null = null
let writing: Promise<void> = Promise.resolve()

function storePath(): string {
  return join(app.getPath('userData'), 'learned-terms.json')
}

function getLearner(): TermLearner {
  if (learner) return learner
  const path = storePath()
  let records: PairRecord[] = []
  if (existsSync(path)) {
    try {
      records = sanitizeRecords((JSON.parse(readFileSync(path, 'utf-8')) as { pairs?: unknown }).pairs)
    } catch (err) {
      // 壊れていれば空から始める（次に書くときに上書きする）
      console.warn('[kotodama] learning: could not read learned-terms.json:', err instanceof Error ? err.message : err)
    }
  }
  learner = new TermLearner(records)
  return learner
}

/** 書きかけで落ちてもファイルが壊れないよう、一時ファイルに書いてから置き換える。書く順番は呼んだ順 */
function persist(target: TermLearner): void {
  const json = JSON.stringify(target.toJSON(), null, 2)
  const path = storePath()
  const tmp = `${path}.tmp`
  writing = writing
    .then(async () => {
      await writeFile(tmp, json, 'utf-8')
      await rename(tmp, path)
    })
    .catch((err) => {
      console.warn('[kotodama] learning: could not save:', err instanceof Error ? err.message : err)
    })
}

function localDate(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * 1 回の録音の AI 補正の結果から直し方を覚える。見つけた直し方の数を返す。
 * skip が true を返す直し方（プロジェクトのファイルへの直しなど）は覚えない。
 * 貼り付けの後に呼ぶ。失敗しても録音には響かせない
 */
export function learnFromSession(
  samples: readonly CorrectionSample[],
  dictionary: readonly DictionaryEntry[],
  skip?: (fix: TermFix) => boolean
): number {
  if (!samples.length) return 0
  try {
    const target = getLearner()
    const before = target.summary(dictionary).candidates.length
    const found = target.observe(samples, localDate(), skip)
    persist(target)
    if (found) {
      const after = target.summary(dictionary).candidates.length
      const added = after > before ? `, ${after - before} new candidate(s)` : ''
      // 直し方の中身（話した語）はログに出さない
      console.log(`[kotodama] learning: ${found} fix(es) recorded, ${after} candidate(s)${added}`)
    }
    return found
  } catch (err) {
    console.warn('[kotodama] learning failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

export function learningSummary(dictionary: readonly DictionaryEntry[]): LearningSummary {
  try {
    return getLearner().summary(dictionary)
  } catch (err) {
    console.warn('[kotodama] learning: summary failed:', err instanceof Error ? err.message : err)
    return { candidates: [], tracked: 0 }
  }
}

export function dismissLearned(
  from: string,
  to: string,
  dictionary: readonly DictionaryEntry[]
): LearningSummary {
  const target = getLearner()
  if (target.dismiss(from, to)) persist(target)
  return target.summary(dictionary)
}

export function clearLearning(): LearningSummary {
  const target = getLearner()
  target.clear()
  persist(target)
  return { candidates: [], tracked: 0 }
}

/** 設定を保存したときに呼ぶ。辞書に入った直し方は、もう数えない */
export function forgetLearnedCovered(dictionary: readonly DictionaryEntry[]): void {
  try {
    const target = getLearner()
    if (target.forgetCovered(dictionary)) persist(target)
  } catch (err) {
    console.warn('[kotodama] learning: cleanup failed:', err instanceof Error ? err.message : err)
  }
}
