/**
 * 停止→貼り付けのレイテンシ計測。セッションごとに 1 行ログと JSONL 1 行を出す。
 * 時刻はすべて録音停止（T0）からの相対 ms。補正は録音中に始まるため負の値もありうる。
 * 貼れなかったセッション（中断・エラー・時間切れ・何も話さなかった）も outcome を付けて残す（補強 1）。
 * outcome のない古い行は ok。
 * at は端末の時刻を時差つきで書く（日本の設定なら 2026-12-16T14:11:10.123+09:00）。2026-12-16 より前の行は UTC（末尾が Z）
 */
import { app } from 'electron'
import { appendFile } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

export type LatencyMark = 'audioEnd' | 'commit' | 'commitSkipped' | 'sttDone' | 'llmDone' | 'paste'

/**
 * セッションの結果。ok = 貼った / partial = 一部の区切りを聞き取れないまま貼った /
 * copied = 貼れないのでクリップボードに入れた / empty = 文がなかった / cancel = 中断 /
 * error = エラー / timeout = 停止後に文字起こしが返らなかった
 */
export type SessionOutcome = 'ok' | 'partial' | 'copied' | 'empty' | 'cancel' | 'error' | 'timeout'

/** 計測ログに残すエラー文の長さの上限 */
const ERROR_MAX_CHARS = 200
/** 書く前の調べもの（waitFor）を待つ上限。過ぎたら、その項目なしで書く */
const PENDING_WAIT_MS = 2000

type CorrectionOutcome = 'ok' | 'cut' | 'failed'

interface CorrectionRecord {
  startAt: number
  endAt?: number
  outcome?: CorrectionOutcome
  serviceTier?: string
}

export type LatencyMeta = Record<string, string | number | boolean | undefined>

function latencyLogPath(): string {
  return join(app.getPath('userData'), 'latency.jsonl')
}

/**
 * 端末の時刻を、時差つきの ISO 8601 で書く（例: 2026-12-16T14:11:10.123+09:00）。
 * 読む人がそのまま日本時間として読め、Date.parse でも元の時刻に戻せる
 */
export function localIsoString(date: Date = new Date()): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  const offset = -date.getTimezoneOffset()
  const abs = Math.abs(offset)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${offset >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

export class LatencyTrace {
  private stopAt: number | null = null
  private readonly marks = new Map<LatencyMark, number>()
  private readonly corrections: CorrectionRecord[] = []
  private readonly meta: LatencyMeta = {}
  private reported = false
  private readonly pending: Promise<unknown>[] = []

  /** 録音停止の時刻（T0）。以降の相対時刻の基準になる */
  markStop(): void {
    this.stopAt = performance.now()
  }

  get stopped(): boolean {
    return this.stopAt !== null
  }

  /** T0 から ms 後の絶対時刻（performance.now 基準）。締切計算用 */
  deadlineAfterStop(ms: number): number {
    return (this.stopAt ?? performance.now()) + ms
  }

  mark(name: LatencyMark): void {
    if (!this.marks.has(name)) this.marks.set(name, performance.now())
  }

  setMeta(meta: LatencyMeta): void {
    Object.assign(this.meta, meta)
  }

  /** 補正リクエストの開始を記録し、終了時に呼ぶ関数を返す */
  startCorrection(): (outcome: CorrectionOutcome, serviceTier?: string) => void {
    const record: CorrectionRecord = { startAt: performance.now() }
    this.corrections.push(record)
    return (outcome, serviceTier) => {
      if (record.outcome) return
      record.endAt = performance.now()
      record.outcome = outcome
      record.serviceTier = serviceTier
    }
  }

  private rel(at: number | undefined): number | undefined {
    if (at === undefined || this.stopAt === null) return undefined
    return Math.round(at - this.stopAt)
  }

  /**
   * 書く前に済ませたい調べもの（終わったら setMeta する。前面の様子など）。report はこれを最大 2 秒待ってから書く。
   * セッションの後始末は待たせない
   */
  waitFor(task: Promise<unknown>): void {
    if (this.reported) return
    this.pending.push(task.catch(() => undefined))
  }

  /**
   * 1 行ログを出し、JSONL へ追記する。二重呼び出しでは何もしない。
   * 停止前に終わったセッション（中断・録音中のエラー）は、停止からの時刻が空になる。
   * waitFor の調べものがあれば、終わるのを待ってから書く（at は待つ前の時刻）
   */
  report(outcome: SessionOutcome = 'ok', error?: string): void {
    if (this.reported) return
    this.reported = true
    const at = localIsoString()
    if (!this.pending.length) {
      this.write(outcome, error, at)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PENDING_WAIT_MS)
    })
    void Promise.race([Promise.all(this.pending), limit]).then(() => {
      clearTimeout(timer)
      this.write(outcome, error, at)
    })
  }

  private write(outcome: SessionOutcome, error: string | undefined, at: string): void {
    const marks: Partial<Record<LatencyMark, number>> = {}
    for (const [name, at] of this.marks) marks[name] = this.rel(at)

    const done = this.corrections.filter((c) => c.outcome)
    const cut = done.filter((c) => c.outcome === 'cut').length
    const failed = done.filter((c) => c.outcome === 'failed').length
    const durations = done
      .filter((c) => c.endAt !== undefined)
      .map((c) => Math.round((c.endAt as number) - c.startAt))
    const tiers = [...new Set(done.map((c) => c.serviceTier).filter(Boolean))]
    // 補正ごとの「開始..終了 結果」（停止からの相対 ms）。どの区間がどれだけかかり、どこで打ち切られたかを見る
    const spans = done.map((c) => `${this.rel(c.startAt)}..${this.rel(c.endAt)} ${c.outcome}`)

    // API キーらしい文字列は伏せる（「Incorrect API key provided: sk-...」が入ることがある）
    const errorText = error ? error.replace(/sk-[\w*-]+/g, 'sk-…').slice(0, ERROR_MAX_CHARS) : undefined
    const entry = {
      at,
      outcome,
      error: errorText,
      total: marks.paste,
      ...marks,
      corrections: done.length,
      correctionsCut: cut,
      correctionsFailed: failed,
      correctionMaxMs: durations.length ? Math.max(...durations) : undefined,
      lastCorrectionMs: durations.length ? durations[durations.length - 1] : undefined,
      appliedTier: tiers.join(',') || undefined,
      correctionSpans: spans.length ? spans : undefined,
      ...this.meta
    }

    const fmt = (v: number | undefined): string => (v === undefined ? '-' : `+${v}`)
    const commit = marks.commit !== undefined ? fmt(marks.commit) : marks.commitSkipped !== undefined ? 'skip' : '-'
    const llm = done.length ? `${fmt(marks.llmDone)} (${cut}/${done.length} cut${failed ? `, ${failed} failed` : ''})` : 'off'
    const metaText = Object.entries(this.meta)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')
    console.log(
      `[kotodama] latency outcome=${outcome} total=${marks.paste ?? '-'}ms audioEnd=${fmt(marks.audioEnd)} commit=${commit} stt=${fmt(marks.sttDone)} llm=${llm} paste=${fmt(marks.paste)} tier=${entry.appliedTier ?? '-'} ${metaText}`
    )

    appendFile(latencyLogPath(), `${JSON.stringify(entry)}\n`, 'utf-8', (err) => {
      if (err) console.error('[kotodama] latency log write failed:', err.message)
    })
  }
}
