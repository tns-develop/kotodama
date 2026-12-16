/**
 * ピルに出す入力の音量（補強 6）。PCM16 の RMS を dBFS にし、-60〜-10 dBFS を 0〜1 に直す。
 * 約 5ms ごとに届くチャンクを、間隔（既定 100ms）ごとの最大値に間引いて送る（10 回/秒ほど）
 */

/** これより小さい音は 0（無音・マイクを指でふさいだとき） */
const FLOOR_DB = -60
/** これより大きい音は 1 */
const CEIL_DB = -10
export const LEVEL_INTERVAL_MS = 100

/** PCM16（リトルエンディアン）の RMS を 0〜1 で返す */
export function pcmRms(chunk: ArrayBuffer): number {
  const view = new DataView(chunk)
  const samples = chunk.byteLength >> 1
  if (!samples) return 0
  let sumSq = 0
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * 2, true) / 32768
    sumSq += s * s
  }
  return Math.sqrt(sumSq / samples)
}

/** RMS（0〜1）をメーターの値（0〜1）に直す */
export function levelFromRms(rms: number): number {
  if (rms <= 0) return 0
  const db = 20 * Math.log10(rms)
  const level = (db - FLOOR_DB) / (CEIL_DB - FLOOR_DB)
  return Math.round(Math.min(1, Math.max(0, level)) * 100) / 100
}

export class LevelMeter {
  private peak = 0
  private lastSentAt = 0

  constructor(
    private readonly send: (level: number) => void,
    private readonly intervalMs = LEVEL_INTERVAL_MS
  ) {}

  push(chunk: ArrayBuffer, now = Date.now()): void {
    this.peak = Math.max(this.peak, pcmRms(chunk))
    if (now - this.lastSentAt < this.intervalMs) return
    this.lastSentAt = now
    const level = levelFromRms(this.peak)
    this.peak = 0
    this.send(level)
  }
}
