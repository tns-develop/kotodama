/**
 * 1 回の録音セッションの文字起こし区間を管理する。
 *
 * 無音で区切られた区間ごとに文字起こしが確定するので（vad.ts）、確定した区間から
 * すぐ LLM 補正を始める（録音中に補正が進む）。停止後は finalize() で締切まで補正を待ち、
 * 間に合わなかった区間はルール辞書補正の結果で埋めて連結する。
 *
 * 文字起こしが最後まで返らない（停止後の時間切れ・接続が切れた）ときは giveUp() で確定待ちをやめ、
 * 確定した区間だけで finalize() する（補強 1。確定した文を捨てない）。
 *
 * 短い区切り（15 文字以下で、カタカナ・英字・数字を含まない）は、停止後に補正を待たない（補強 7。設定で OFF にできる）。
 * 用語は辞書の置換で直っている。補正が先に終わっていれば補正後の文を使う
 */
import { performance } from 'node:perf_hooks'
import { AppConfig, CorrectionLevel, CorrectionProgress } from '@shared/ipc'
import type { DictionaryEntry } from '@shared/dictionary'
import { applyRuleDictionary, correctSegment, type ProjectFilesPrompt } from './post-process'
import { LatencyTrace } from './latency'
import { CLIPS_MAX, formatClipList, insertMarkers, normalizeClip, type ClipText } from './clip-refs'
import type { CorrectionSample } from './term-learning'

type CorrectionEnd = (outcome: 'ok' | 'cut' | 'failed', serviceTier?: string) => void

interface Segment {
  itemId: string
  /** 確定前に届いた差分（オーバーレイ表示用） */
  deltas: string
  /** 音声バッファとして commit 済みか。commit 済みの区間だけ確定を待つ */
  committed: boolean
  /** 何番目の commit で確定した区間か（0 始まり）。録音中のコピーをどの区間に添えるかに使う */
  ordinal: number | null
  /** 確定テキスト。null は未確定 */
  raw: string | null
  /** 文字起こしに失敗した区間（空文字で確定扱いにしている） */
  failed: boolean
  /** ルール辞書補正後のテキスト（LLM 補正が間に合わないときに使う） */
  ruled: string
  /** LLM 補正の結果。null は未完了または失敗 */
  corrected: string | null
  /** LLM 補正を始めた時刻（performance.now 基準）。品質優先の締切計算に使う */
  correctionStartedAt: number | null
  controller: AbortController | null
  correction: Promise<void> | null
  endCorrection: CorrectionEnd | null
  /** 補正が終わった（成功・失敗・中断のどれでも） */
  correctionSettled: boolean
}

export interface PipelineOptions {
  config: AppConfig
  apiKey: string
  /** 区間ごとに LLM 補正をかけるか（ディクテーションかつ LLM 補正 ON のとき） */
  correct: boolean
  /** このセッションの用語辞書。確定した区間の置換と、LLM 補正の用語集に使う */
  dictionary: readonly DictionaryEntry[]
  /**
   * LLM 補正に渡すプロジェクトのファイル名（感動 D）。録音開始と並行して調べるので Promise で受け、
   * 補正を始めるときに待つ（ふつうは最初の区間が確定する前に終わっている）
   */
  project?: Promise<ProjectFilesPrompt | null>
  trace: LatencyTrace
  /** オーバーレイに出す全文が変わったときに呼ばれる */
  onDisplayText: (text: string) => void
  /** 停止後に待っている補正の進み具合（補強 6）。待ち終わったら null */
  onProgress?: (progress: CorrectionProgress | null) => void
}

/** 録音中にコピーしたテキスト。ordinal は添える区間（何番目の commit か） */
interface Clip extends ClipText {
  ordinal: number
}

/** 日本語・中国語の文字と全角記号。境界がこれならスペースを入れずにつなぐ */
const CJK_OR_FULLWIDTH = /[　-〿぀-ヿ㐀-鿿豈-﫿＀-￯]/

/** 停止後に補正を待たない区切りの長さの上限（補強 7） */
export const QUICK_SEGMENT_MAX_CHARS = 15
/** カタカナ（半角も）・長音・英字・数字（全角も）。用語やコードが混ざっている区切りは補正を待つ */
const NEEDS_CORRECTION_CHARS = /[ァ-ヺーｦ-ﾟA-Za-z0-9Ａ-Ｚａ-ｚ０-９]/
/** フィラー・言いよどみ。整える強さが「表記だけ」でないなら、消すために補正を待つ */
const FILLER_PATTERN = /(えっと|えと|あのー?|あー|うーん|うん|そのー|まあ|なんか|えー)/

/**
 * 停止後に補正を待たなくてよい短い区切りか（補強 7）。15 文字以下で、カタカナ・英字・数字を含まない。
 * フィラーを消す・言い直しを整える設定なら、フィラーを含む区切りは待つ
 */
export function isQuickSegment(raw: string, level: CorrectionLevel): boolean {
  const text = raw.trim()
  if (!text || [...text].length > QUICK_SEGMENT_MAX_CHARS) return false
  if (NEEDS_CORRECTION_CHARS.test(text)) return false
  if (level !== 'notation' && FILLER_PATTERN.test(text)) return false
  return true
}

/** 区間をつなぐ。境界が CJK 文字・全角記号なら空文字、それ以外は半角スペース。 */
export function joinSegments(parts: string[]): string {
  let out = ''
  for (const part of parts) {
    const text = part.trim()
    if (!text) continue
    if (!out) {
      out = text
      continue
    }
    const needsSpace = !CJK_OR_FULLWIDTH.test(out.slice(-1)) && !CJK_OR_FULLWIDTH.test(text[0])
    out += needsSpace ? ` ${text}` : text
  }
  return out
}

export class TranscriptPipeline {
  private readonly segments: Segment[] = []
  private readonly byId = new Map<string, Segment>()
  /** 送ったが committed / 空振りの応答がまだ来ていない commit の数 */
  private pendingCommits = 0
  /** 送った commit の数 */
  private commitsSent = 0
  /** commit の応答（committed / 空振り）を受けた数。応答は送った順に来るので、i 番目の応答が i 番目の commit */
  private commitResponses = 0
  private readonly clips: Clip[] = []
  private waiters: Array<() => void> = []
  private aborted = false
  /** 確定待ちをやめた理由。null なら最後まで待っている */
  private gaveUpReason: { outcome: 'timeout' | 'error'; message: string } | null = null
  /** 停止後に待っている補正（進み具合を知らせる相手）。finalize の間だけ */
  private progressTargets: Segment[] | null = null

  constructor(private readonly opts: PipelineOptions) {}

  get isAborted(): boolean {
    return this.aborted
  }

  get segmentCount(): number {
    return this.segments.length
  }

  get clipCount(): number {
    return this.clips.length
  }

  /** 文字起こしに失敗した区間の数 */
  get failedCount(): number {
    return this.segments.filter((s) => s.failed).length
  }

  /** 確定待ちをやめた理由（giveUp）。最後まで待てたなら null */
  get gaveUp(): { outcome: 'timeout' | 'error'; message: string } | null {
    return this.gaveUpReason
  }

  /** commit 済みの区間がすべて確定し、commit の応答待ちもない */
  get settled(): boolean {
    return this.isSettled()
  }

  /**
   * 文字起こしが最後まで返らないので、確定待ちをやめる（停止後の時間切れ・接続が切れた）。
   * whenAllCompleted() はすぐ返り、finalize() は確定した区間だけで文を作る。
   * すでに確定がそろっている・中断済み・やめ済みなら何もしないで false
   */
  giveUp(outcome: 'timeout' | 'error', message: string): boolean {
    if (this.aborted || this.gaveUpReason || this.isSettled()) return false
    this.gaveUpReason = { outcome, message }
    this.flushWaiters()
    return true
  }

  /** commit を送った。応答（committed か空振り）が来るまで確定待ちに含める */
  onCommitSent(): void {
    if (this.aborted) return
    this.pendingCommits++
    this.commitsSent++
  }

  onCommitted(itemId: string): void {
    if (this.aborted) return
    const seg = this.ensure(itemId)
    seg.committed = true
    if (seg.ordinal === null) seg.ordinal = this.commitResponses
    this.commitResponses++
    this.pendingCommits = Math.max(0, this.pendingCommits - 1)
    this.notify()
  }

  onCommitEmpty(): void {
    if (this.aborted) return
    this.commitResponses++
    this.pendingCommits = Math.max(0, this.pendingCommits - 1)
    this.notify()
  }

  /**
   * 録音中にコピーしたテキストを添える。話している最中（最後の commit 以降に発話がある）なら今の区間に、
   * 区切りの無音中なら直前の区間に添える（「このエラー」と言ってからコピーする、を直前の区間に結びつける）。
   * 添えたら通し番号、空・上限超えなら null
   */
  addClip(raw: string, speaking: boolean): number | null {
    if (this.aborted || this.clips.length >= CLIPS_MAX) return null
    const clip = normalizeClip(raw)
    if (!clip) return null
    const ordinal = speaking ? this.commitsSent : Math.max(0, this.commitsSent - 1)
    this.clips.push({ ...clip, ordinal })
    return this.clips.length
  }

  onDelta(itemId: string, delta: string): void {
    if (this.aborted) return
    const seg = this.ensure(itemId)
    seg.deltas += delta
    this.emitDisplay()
  }

  /** 区間の文字起こしに失敗した。待ち続けないよう空文字で確定扱いにし、失敗の数に入れる */
  onFailed(itemId: string): void {
    if (this.aborted) return
    this.ensure(itemId).failed = true
    this.onCompleted(itemId, '')
  }

  onCompleted(itemId: string, text: string): void {
    if (this.aborted) return
    const seg = this.ensure(itemId)
    seg.committed = true
    seg.raw = text
    seg.ruled = applyRuleDictionary(text, this.opts.dictionary)
    if (this.opts.correct && seg.ruled.trim()) this.startCorrection(seg)
    this.emitDisplay()
    this.notify()
  }

  /** commit 済みの区間がすべて確定し、commit の応答待ちもなくなったら（または確定待ちをやめたら）resolve する */
  whenAllCompleted(): Promise<void> {
    if (this.isSettled() || this.gaveUpReason || this.aborted) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  /** 未完了の補正のうち、最後に始まったものの開始時刻。未完了がなければ null */
  lastPendingCorrectionStartedAt(): number | null {
    let latest: number | null = null
    for (const seg of this.segments) {
      if (!seg.correction || seg.corrected !== null || seg.correctionStartedAt === null) continue
      if (this.skipsWait(seg)) continue
      if (latest === null || seg.correctionStartedAt > latest) latest = seg.correctionStartedAt
    }
    return latest
  }

  /** 停止後にこの区切りの補正を待たないか（補強 7） */
  private skipsWait(seg: Segment): boolean {
    return !!this.opts.config.quickShortSegments && isQuickSegment(seg.raw ?? '', this.opts.config.correctionLevel)
  }

  /** 確定テキストを連結したもの（音声編集の指示文に使う） */
  rawText(): string {
    return joinSegments(this.segments.map((s) => s.raw ?? ''))
  }

  /**
   * LLM 補正が間に合った区間の、補正にかけた文（ルール辞書の置換後）と補正後の文。
   * 使うほど言葉を覚える（term-learning.ts）の材料。finalize の後に呼ぶ
   */
  correctionSamples(): CorrectionSample[] {
    return this.segments.flatMap((s) =>
      s.raw !== null && s.corrected !== null ? [{ input: s.ruled, output: s.corrected }] : []
    )
  }

  /**
   * 締切（performance.now 基準の絶対時刻）まで補正を待ち、貼り付けるテキストを返す。
   * 締切までに返らなかった補正は中断し、その区間はルール辞書補正の結果を使う。
   */
  async finalize(deadlineAt: number): Promise<string> {
    const strays = this.segments.filter((s) => !s.committed && s.raw === null)
    if (strays.length) {
      // commit 前の差分と commit 後の item_id が一致しない場合にここへ来る（表示が二重になる）
      console.warn(`[kotodama] ${strays.length} uncommitted segment(s) ignored at finalize`)
    }

    const pending = this.segments.filter((s) => s.correction && s.corrected === null && !s.correctionSettled)
    // 短い区切りは待たない（補強 7）。待つ相手に入れず、締切が来たら下で打ち切る
    const waited = pending.filter((s) => !this.skipsWait(s))
    const quickSkipped = pending.length - waited.length
    if (quickSkipped) this.opts.trace.setMeta({ quickSkipped })
    const remaining = deadlineAt - performance.now()
    if (waited.length && remaining > 0) {
      // 進み具合（補正中 1/3）。数えるのは、停止した時点でまだ終わっていなかった区切り
      this.progressTargets = waited
      this.emitProgress()
      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        Promise.all(waited.map((s) => s.correction as Promise<void>)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining)
        })
      ])
      if (timer) clearTimeout(timer)
      this.progressTargets = null
      this.opts.onProgress?.(null)
    }

    let anyCorrection = false
    for (const seg of this.segments) {
      if (!seg.correction) continue
      anyCorrection = true
      if (seg.corrected === null) {
        // 計測の記録を先に確定させてから中断する（中断の後処理は貼り付けより後に走りうる）
        seg.endCorrection?.('cut')
        seg.controller?.abort()
      }
    }
    if (anyCorrection) this.opts.trace.mark('llmDone')
    return this.compose()
  }

  /**
   * 今ある文（確定した区間の、補正が済んでいれば補正後、まだならルール辞書補正の結果）。補正は待たない。
   * 録音中に接続が切れたとき、途中までの文を履歴に残すのに使う
   */
  currentText(): string {
    return this.compose()
  }

  /** 確定した区間をつなぎ、録音中のコピーの番号と中身を添える */
  private compose(): string {
    const done = this.segments.filter((s) => s.raw !== null)
    const { bySegment, unplaced } = this.clipNumbers(done)
    let text = joinSegments(
      done.map((s) => insertMarkers(s.corrected ?? s.ruled, bySegment.get(s) ?? []))
    )
    // 何も話していなければ、コピーだけを貼ることはしない
    if (!text || !this.clips.length) return text
    if (unplaced.length) text = insertMarkers(text, unplaced)
    return `${text}\n\n${formatClipList(this.clips)}`
  }

  /**
   * コピーの番号を、添える区間ごとにまとめる。添える区間が空振り・文字起こし失敗で文がなければ、
   * その前の文のある区間に、前になければ最初の区間に添える。文のある区間が 1 つもなければ unplaced
   */
  private clipNumbers(done: Segment[]): { bySegment: Map<Segment, number[]>; unplaced: number[] } {
    const bySegment = new Map<Segment, number[]>()
    const unplaced: number[] = []
    const candidates = done
      .filter((s) => s.ordinal !== null && (s.corrected ?? s.ruled).trim())
      .sort((a, b) => (a.ordinal as number) - (b.ordinal as number))
    this.clips.forEach((clip, i) => {
      let target: Segment | null = null
      for (const seg of candidates) {
        if ((seg.ordinal as number) > clip.ordinal) break
        target = seg
      }
      target ??= candidates[0] ?? null
      if (!target) {
        unplaced.push(i + 1)
        return
      }
      bySegment.set(target, [...(bySegment.get(target) ?? []), i + 1])
    })
    return { bySegment, unplaced }
  }

  /** セッション終了・キャンセル時。実行中の補正を中断し、以降のイベントを無視する */
  abort(): void {
    if (this.aborted) return
    this.aborted = true
    for (const seg of this.segments) seg.controller?.abort()
    this.flushWaiters()
  }

  private ensure(itemId: string): Segment {
    let seg = this.byId.get(itemId)
    if (!seg) {
      seg = {
        itemId,
        deltas: '',
        committed: false,
        ordinal: null,
        raw: null,
        failed: false,
        ruled: '',
        corrected: null,
        correctionStartedAt: null,
        controller: null,
        correction: null,
        endCorrection: null,
        correctionSettled: false
      }
      this.byId.set(itemId, seg)
      this.segments.push(seg)
    }
    return seg
  }

  private startCorrection(seg: Segment): void {
    const { config, apiKey, trace, dictionary } = this.opts
    const controller = new AbortController()
    const end = trace.startCorrection()
    seg.controller = controller
    seg.endCorrection = end
    seg.correctionStartedAt = performance.now()
    const context = this.contextBefore(seg)
    seg.correction = (this.opts.project ?? Promise.resolve(null))
      .then((project) =>
        correctSegment(seg.ruled, context, config, apiKey, controller.signal, dictionary, project)
      )
      .then((result) => {
        if (result && !controller.signal.aborted) {
          seg.corrected = result.content
          end('ok', result.serviceTier)
        } else {
          end(controller.signal.aborted ? 'cut' : 'failed')
        }
      })
      .catch(() => end('failed'))
      .finally(() => {
        seg.correctionSettled = true
        if (this.progressTargets?.includes(seg)) this.emitProgress()
      })
  }

  private emitProgress(): void {
    const targets = this.progressTargets
    if (!targets || this.aborted) return
    this.opts.onProgress?.({ done: targets.filter((s) => s.correctionSettled).length, total: targets.length })
  }

  /** 直前の確定済み区間のテキスト（補正の参考文脈） */
  private contextBefore(seg: Segment): string {
    const index = this.segments.indexOf(seg)
    for (let i = index - 1; i >= 0; i--) {
      const prev = this.segments[i]
      if (prev.raw !== null && prev.raw.trim()) return prev.corrected ?? prev.ruled
    }
    return ''
  }

  /** 確定した区間は置換後の文を出す（ピルの表示と貼る文で用語の表記が食い違わないように） */
  private displayText(): string {
    return joinSegments(this.segments.map((s) => (s.raw !== null ? s.ruled : s.deltas)))
  }

  private emitDisplay(): void {
    this.opts.onDisplayText(this.displayText())
  }

  private isSettled(): boolean {
    return this.pendingCommits === 0 && this.segments.every((s) => !s.committed || s.raw !== null)
  }

  private notify(): void {
    if (this.isSettled()) this.flushWaiters()
  }

  private flushWaiters(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }
}
