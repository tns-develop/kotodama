/**
 * 結果の履歴（補強 4）と、失敗した録音の救い（補強 1）で使う型と上限。main と設定画面・履歴の画面で共有する。
 */
import type { RecordingMode } from './ipc'

/**
 * 1 回の録音の結果。
 * pasted = 貼った / copied = 貼れなかったのでクリップボードに入れた（アクセシビリティの許可がないなど）/
 * partial = 途中まで（文字起こしが最後まで返らなかった・一部の区切りを聞き取れなかった）/
 * translated = 選択した英語を日本語に訳した（貼らずにウィンドウとクリップボードに出した）/
 * failed = 文が残らなかった（音声があれば文字起こしし直せる）/ recovered = 残した音声から文字起こしし直した
 */
export type HistoryOutcome = 'pasted' | 'copied' | 'partial' | 'failed' | 'recovered' | 'translated'

export interface HistoryEntry {
  id: string
  /** 録音を始めた時刻（エポック ms） */
  at: number
  mode: RecordingMode
  /** 録音を始めたときに前面にあったアプリの名前（macOS だけ。取れなければ null） */
  app: string | null
  /** 文字起こしの生の文（区切りをつないだもの）。音声編集では話した指示 */
  raw: string
  /** 貼った文（補正後）。音声編集では書き換えた結果。文が残らなかったときは空 */
  text: string
  outcome: HistoryOutcome
  /** 貼れなかった・途中までになった理由（短い文）。うまくいったときは null */
  note: string | null
  /** 残した音声の長さ（秒）。音声を残していなければ null */
  audioSec: number | null
  /** 文字起こしし直せる音声を残しているか */
  hasAudio: boolean
}

/** 履歴の画面に渡すもの */
export interface HistoryListPayload {
  entries: HistoryEntry[]
  /** 暗号化してディスクに残しているか（false ならメモリだけ。終了すると消える） */
  persisted: boolean
  max: number
  /** 文字起こしし直している最中の id */
  busyIds: string[]
}

export type RetranscribeResult = { ok: true } | { ok: false; error: string }

/** 残す件数の選択肢。既定は 50 */
export const HISTORY_MAX_OPTIONS = [20, 50, 100, 200] as const
export const DEFAULT_HISTORY_MAX = 50

/** 設定の件数を選択肢の中に収める（手で書き換えた config.json の値も使えるように） */
export function sanitizeHistoryMax(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : DEFAULT_HISTORY_MAX
  return Math.min(Math.max(n, HISTORY_MAX_OPTIONS[0]), HISTORY_MAX_OPTIONS[HISTORY_MAX_OPTIONS.length - 1])
}

/** トレイなどに並べる 1 行の文。改行を詰め、先頭 max 文字にする */
export function historyPreview(text: string, max = 30): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 貼れる文がある（トレイ・ホットキーから貼れる）か */
export function isPasteable(entry: HistoryEntry): boolean {
  return entry.text.trim() !== ''
}
