/**
 * 結果の履歴（補強 4）と、失敗した録音の音声（補強 1）を持つ。
 *
 * - 履歴は userData/history.bin に、API キーと同じ safeStorage で暗号化して書く（話した内容を平文で残さない）
 * - 失敗した録音の音声（PCM16 24kHz mono）は userData/recovery/<id>.bin に暗号化して書く。新しい 3 件まで、3 日で消す。
 *   文字起こしし直せたら消す
 * - 設定「履歴を残す」が OFF のとき、または OS の暗号化が使えないときは、メモリだけに持つ（kotodama を終了すると消える）
 * - 書く順番は呼んだ順。書きかけで落ちても壊れないよう、一時ファイルに書いてから置き換える
 */
import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RecordingMode } from '@shared/ipc'
import {
  DEFAULT_HISTORY_MAX,
  sanitizeHistoryMax,
  type HistoryEntry,
  type HistoryListPayload,
  type HistoryOutcome
} from '@shared/history'

/** 音声を残す件数の上限。回線が悪いと続けて失敗しやすいので、直近の 1 件だけにはしない */
export const RECOVERY_AUDIO_MAX = 3
/** 音声を残す期間 */
export const RECOVERY_AUDIO_KEEP_MS = 3 * 24 * 60 * 60 * 1000

const OUTCOMES: ReadonlySet<string> = new Set<HistoryOutcome>(['pasted', 'copied', 'partial', 'failed', 'recovered', 'translated'])

export interface NewHistoryEntry {
  at: number
  mode: RecordingMode
  app: string | null
  raw: string
  text: string
  outcome: HistoryOutcome
  note: string | null
}

interface HistorySettings {
  enabled: boolean
  max: number
}

let entries: HistoryEntry[] = []
/** メモリに持っている音声（ディスクに残さないとき）。ディスクに残すときは書いたら手放す */
const memoryAudio = new Map<string, Buffer>()
const busy = new Set<string>()
const listeners: Array<() => void> = []
let settings: HistorySettings | null = null
let persisted = false
let loaded = false
let writing: Promise<void> = Promise.resolve()
let warnedNoEncryption = false

function historyPath(): string {
  return join(app.getPath('userData'), 'history.bin')
}

function recoveryDir(): string {
  return join(app.getPath('userData'), 'recovery')
}

function audioPath(id: string): string {
  return join(recoveryDir(), `${id}.bin`)
}

function encryptionAvailable(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

/** 読んだ履歴の 1 件を検査する。形が違うものは落とす */
function sanitizeEntry(value: unknown): HistoryEntry | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== 'string' || !/^[\w-]{1,64}$/.test(v.id)) return null
  if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null
  if (v.mode !== 'dictate' && v.mode !== 'edit' && v.mode !== 'fix' && v.mode !== 'reply') return null
  if (typeof v.outcome !== 'string' || !OUTCOMES.has(v.outcome)) return null
  return {
    id: v.id,
    at: v.at,
    mode: v.mode,
    app: typeof v.app === 'string' ? v.app : null,
    raw: typeof v.raw === 'string' ? v.raw : '',
    text: typeof v.text === 'string' ? v.text : '',
    outcome: v.outcome as HistoryOutcome,
    note: typeof v.note === 'string' ? v.note : null,
    audioSec: typeof v.audioSec === 'number' && Number.isFinite(v.audioSec) ? v.audioSec : null,
    hasAudio: v.hasAudio === true
  }
}

export function sanitizeEntries(value: unknown): HistoryEntry[] {
  if (!Array.isArray(value)) return []
  const out: HistoryEntry[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const entry = sanitizeEntry(item)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out.sort((a, b) => b.at - a.at)
}

/**
 * 件数の上限と、音声を残す件数・期間で切る（entries は新しい順）。音声を手放した id を返す。
 * 音声だけ手放した項目は、文と記録を残す
 */
export function pruneEntries(
  list: readonly HistoryEntry[],
  max: number,
  now: number
): { entries: HistoryEntry[]; droppedAudio: string[]; removed: string[] } {
  const kept = list.slice(0, max)
  const removed = list.slice(max).map((e) => e.id)
  const droppedAudio = list.slice(max).filter((e) => e.hasAudio).map((e) => e.id)
  let withAudio = 0
  const entriesOut = kept.map((entry) => {
    if (!entry.hasAudio) return entry
    withAudio++
    if (withAudio <= RECOVERY_AUDIO_MAX && now - entry.at <= RECOVERY_AUDIO_KEEP_MS) return entry
    droppedAudio.push(entry.id)
    return { ...entry, hasAudio: false, audioSec: null }
  })
  return { entries: entriesOut, droppedAudio, removed }
}

function currentSettings(): HistorySettings {
  return settings ?? { enabled: true, max: DEFAULT_HISTORY_MAX }
}

function notify(): void {
  for (const cb of listeners) {
    try {
      cb()
    } catch (err) {
      console.warn('[kotodama] history listener failed:', err instanceof Error ? err.message : err)
    }
  }
}

function queue(task: () => Promise<void>, what: string): void {
  writing = writing.then(task).catch((err) => {
    console.warn(`[kotodama] history: could not ${what}:`, err instanceof Error ? err.message : err)
  })
}

/** 履歴の一覧を暗号化して書く。ディスクに残さないときは何もしない */
function persistEntries(): void {
  if (!persisted) return
  const blob = safeStorage.encryptString(JSON.stringify({ version: 1, entries }))
  const path = historyPath()
  queue(async () => {
    await writeFile(`${path}.tmp`, blob)
    await rename(`${path}.tmp`, path)
  }, 'save history')
}

/** 音声を暗号化して書く。書き終えるまではメモリにも持つ（すぐ文字起こしし直しても読めるように） */
function writeAudio(id: string, pcm: Buffer): void {
  const blob = safeStorage.encryptString(pcm.toString('base64'))
  const path = audioPath(id)
  memoryAudio.set(id, pcm)
  queue(async () => {
    await mkdir(recoveryDir(), { recursive: true })
    await writeFile(`${path}.tmp`, blob)
    await rename(`${path}.tmp`, path)
    if (persisted && memoryAudio.get(id) === pcm) memoryAudio.delete(id)
  }, 'save audio')
}

function removeAudio(ids: readonly string[]): void {
  for (const id of ids) memoryAudio.delete(id)
  if (!persisted || !ids.length) return
  queue(async () => {
    for (const id of ids) await unlink(audioPath(id)).catch(() => undefined)
  }, 'remove audio')
}

/** ディスクの音声を読む（復号する）。なければ null */
function readAudioFile(id: string): Buffer | null {
  const path = audioPath(id)
  if (!existsSync(path)) return null
  try {
    return Buffer.from(safeStorage.decryptString(readFileSync(path)), 'base64')
  } catch (err) {
    console.warn('[kotodama] history: could not read audio:', err instanceof Error ? err.message : err)
    return null
  }
}

/** 上限で切り、手放した音声を消す。変わったら true */
function prune(now = Date.now()): boolean {
  const result = pruneEntries(entries, currentSettings().max, now)
  const changed = result.removed.length > 0 || result.droppedAudio.length > 0
  entries = result.entries
  removeAudio(result.droppedAudio)
  return changed
}

/** 履歴から参照されていない音声のファイル（前回の終了前に消し損ねたもの）を消す */
function sweepRecoveryDir(): void {
  const dir = recoveryDir()
  if (!existsSync(dir)) return
  const wanted = new Set(entries.filter((e) => e.hasAudio).map((e) => `${e.id}.bin`))
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  const stale = names.filter((name) => !wanted.has(name))
  if (!stale.length) return
  queue(async () => {
    for (const name of stale) await unlink(join(dir, name)).catch(() => undefined)
  }, 'sweep audio')
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  const wantDisk = currentSettings().enabled
  persisted = wantDisk && encryptionAvailable()
  if (wantDisk && !persisted && !warnedNoEncryption) {
    warnedNoEncryption = true
    console.warn('[kotodama] history: OS encryption is unavailable, keeping history in memory only')
  }
  if (!persisted) return
  const path = historyPath()
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(safeStorage.decryptString(readFileSync(path))) as { entries?: unknown }
      entries = sanitizeEntries(parsed.entries)
    } catch (err) {
      // 読めなければ空から始める（次に書くときに上書きする）
      console.warn('[kotodama] history: could not read history.bin:', err instanceof Error ? err.message : err)
      entries = []
    }
  }
  // 音声のファイルがなくなっていれば、その項目は文字起こしし直せない
  entries = entries.map((e) => (e.hasAudio && !existsSync(audioPath(e.id)) ? { ...e, hasAudio: false, audioSec: null } : e))
  if (prune()) persistEntries()
  sweepRecoveryDir()
}

/**
 * 設定を反映する。起動時と設定の保存時に呼ぶ。
 * ON → OFF: ディスクの履歴と音声を消し、メモリにだけ持つ。OFF → ON: メモリの分をディスクに書く
 */
export function configureHistory(config: { historyEnabled: boolean; historyMax: number }): void {
  settings = { enabled: config.historyEnabled, max: sanitizeHistoryMax(config.historyMax) }
  if (!loaded) {
    ensureLoaded()
    notify()
    return
  }
  const wantDisk = settings.enabled && encryptionAvailable()
  if (persisted && !wantDisk) {
    // 消す前に音声をメモリへ移す（終了するまでは文字起こしし直せるように）
    for (const e of entries) {
      if (!e.hasAudio || memoryAudio.has(e.id)) continue
      const pcm = readAudioFile(e.id)
      if (pcm) memoryAudio.set(e.id, pcm)
    }
    persisted = false
    const path = historyPath()
    const dir = recoveryDir()
    queue(async () => {
      await rm(path, { force: true })
      await rm(dir, { recursive: true, force: true })
    }, 'remove saved history')
  } else if (!persisted && wantDisk) {
    persisted = true
    // 書き終えたものからメモリを手放す（writeAudio）
    for (const [id, pcm] of [...memoryAudio]) writeAudio(id, pcm)
  }
  prune()
  persistEntries()
  notify()
}

export function onHistoryChange(cb: () => void): void {
  listeners.push(cb)
}

/** 履歴に足す。pcm を渡すと、文字起こしし直せるように音声も残す */
export function addHistory(input: NewHistoryEntry, pcm: Buffer | null = null): HistoryEntry {
  ensureLoaded()
  const keepAudio = !!pcm && pcm.length > 0
  const entry: HistoryEntry = {
    id: randomUUID(),
    ...input,
    audioSec: keepAudio ? Math.round((pcm.length / 48000) * 10) / 10 : null,
    hasAudio: keepAudio
  }
  entries = [entry, ...entries].sort((a, b) => b.at - a.at)
  if (keepAudio) {
    if (persisted) writeAudio(entry.id, pcm)
    else memoryAudio.set(entry.id, pcm)
  }
  prune()
  persistEntries()
  notify()
  return entry
}

/** 文字起こしし直した結果などで書き換える */
export function updateHistory(id: string, patch: Partial<Omit<HistoryEntry, 'id'>>): HistoryEntry | null {
  ensureLoaded()
  const index = entries.findIndex((e) => e.id === id)
  if (index < 0) return null
  const next = { ...entries[index], ...patch }
  if (entries[index].hasAudio && !next.hasAudio) removeAudio([id])
  entries = entries.map((e, i) => (i === index ? next : e))
  persistEntries()
  notify()
  return next
}

/** 新しい順 */
export function listHistory(): HistoryEntry[] {
  ensureLoaded()
  if (prune()) {
    persistEntries()
    notify()
  }
  return entries
}

export function getHistoryEntry(id: string): HistoryEntry | null {
  ensureLoaded()
  return entries.find((e) => e.id === id) ?? null
}

export function deleteHistory(id: string): void {
  ensureLoaded()
  const entry = entries.find((e) => e.id === id)
  if (!entry) return
  entries = entries.filter((e) => e.id !== id)
  if (entry.hasAudio) removeAudio([id])
  persistEntries()
  notify()
}

export function clearHistory(): void {
  ensureLoaded()
  const withAudio = entries.filter((e) => e.hasAudio).map((e) => e.id)
  entries = []
  removeAudio(withAudio)
  memoryAudio.clear()
  persistEntries()
  if (persisted) {
    const dir = recoveryDir()
    queue(() => rm(dir, { recursive: true, force: true }), 'remove audio')
  }
  notify()
}

/** 残した音声（PCM16 24kHz mono）。期限切れ・消えていれば null */
export function readHistoryAudio(id: string): Buffer | null {
  const entry = getHistoryEntry(id)
  if (!entry?.hasAudio) return null
  if (Date.now() - entry.at > RECOVERY_AUDIO_KEEP_MS) return null
  return memoryAudio.get(id) ?? (persisted ? readAudioFile(id) : null)
}

/** 文字起こしし直している最中の印。履歴の画面のボタンに出す */
export function setHistoryBusy(id: string, value: boolean): void {
  if (value) busy.add(id)
  else busy.delete(id)
  notify()
}

export function isHistoryBusy(id: string): boolean {
  return busy.has(id)
}

export function historyPayload(): HistoryListPayload {
  const list = listHistory()
  return {
    entries: list,
    persisted,
    max: currentSettings().max,
    busyIds: [...busy]
  }
}

/** 書きかけの保存を待つ（確認用） */
export function flushHistoryWrites(): Promise<void> {
  return writing
}
