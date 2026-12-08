/**
 * 停止→貼り付けのレイテンシ計測。セッションごとに 1 行ログと JSONL 1 行を出す。
 * 時刻はすべて録音停止（T0）からの相対 ms。補正は録音中に始まるため負の値もありうる。
 */
import { app } from 'electron'
import { appendFile } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

export type LatencyMark = 'audioEnd' | 'commit' | 'commitSkipped' | 'sttDone' | 'llmDone' | 'paste'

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

export class LatencyTrace {
  private stopAt: number | null = null
  private readonly marks = new Map<LatencyMark, number>()
  private readonly corrections: CorrectionRecord[] = []
  private readonly meta: LatencyMeta = {}
  private reported = false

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

  /** 1 行ログを出し、JSONL へ追記する。停止前（キャンセル等）や二重呼び出しでは何もしない */
  report(): void {
    if (this.reported || this.stopAt === null) return
    this.reported = true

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

    const entry = {
      at: new Date().toISOString(),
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
      `[kotodama] latency total=${marks.paste ?? '-'}ms audioEnd=${fmt(marks.audioEnd)} commit=${commit} stt=${fmt(marks.sttDone)} llm=${llm} paste=${fmt(marks.paste)} tier=${entry.appliedTier ?? '-'} ${metaText}`
    )

    appendFile(latencyLogPath(), `${JSON.stringify(entry)}\n`, 'utf-8', (err) => {
      if (err) console.error('[kotodama] latency log write failed:', err.message)
    })
  }
}
