import { join } from 'node:path'
import { app, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron'
import { RecordingState } from '@shared/ipc'
import { historyPreview, isPasteable, type HistoryEntry } from '@shared/history'

let tray: Tray | null = null

export interface TrayHandlers {
  toggleRecording: () => void
  openSettings: () => void
  quit: () => void
  /** 履歴の画面を開く */
  openHistory: () => void
  /** 最近の結果（新しい順）と、文字起こしし直している最中の id */
  recentHistory: () => { entries: readonly HistoryEntry[]; busyIds: readonly string[] }
  pasteHistory: (id: string) => void
  retranscribe: (id: string) => void
}

let handlers: TrayHandlers | null = null
let lastState: RecordingState = 'idle'
let lastRecording = false

/** 「最近の結果」に並べる件数 */
const RECENT_MAX = 5

export interface RecentMenuItem {
  label: string
  /** 押したときの動き。null は押せない行 */
  action: { type: 'paste' | 'retranscribe'; id: string } | null
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 今日なら「12:03」、それより前なら「12/14 12:03」 */
export function timeLabel(at: number, now = Date.now()): string {
  const d = new Date(at)
  const today = new Date(now)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/**
 * 「最近の結果」の行。貼れる文があれば貼る行、音声が残っていれば文字起こしし直す行を出す。
 * どちらもない項目（文も音声も残っていない失敗）は出さない。Windows・Linux では & がメニューの印になるので重ねる
 */
export function recentMenuItems(
  entries: readonly HistoryEntry[],
  busyIds: readonly string[],
  now = Date.now(),
  platform: NodeJS.Platform = process.platform
): RecentMenuItem[] {
  const escape = (text: string): string => (platform === 'darwin' ? text : text.replace(/&/g, '&&'))
  const items: RecentMenuItem[] = []
  let shown = 0
  for (const entry of entries) {
    if (shown >= RECENT_MAX) break
    const pasteable = isPasteable(entry)
    if (!pasteable && !entry.hasAudio) continue
    shown++
    const time = timeLabel(entry.at, now)
    if (pasteable) {
      const prefix = entry.outcome === 'partial' ? '途中まで: ' : ''
      items.push({ label: escape(`${time}  ${prefix}${historyPreview(entry.text)}`), action: { type: 'paste', id: entry.id } })
    }
    if (entry.hasAudio) {
      const busy = busyIds.includes(entry.id)
      const sec = entry.audioSec !== null ? `（${Math.max(1, Math.round(entry.audioSec))} 秒）` : ''
      items.push({
        label: busy ? `${time}  文字起こしし直しています…` : `${time}  音声から文字起こしし直す${sec}`,
        action: busy ? null : { type: 'retranscribe', id: entry.id }
      })
    }
  }
  return items
}

/** 「最近の結果」のサブメニュー。録音の開始から貼り付けまでの間は押せない（クリップボードを使うため） */
function recentSubmenu(busySession: boolean): MenuItemConstructorOptions[] {
  if (!handlers) return []
  const { entries, busyIds } = handlers.recentHistory()
  const items = recentMenuItems(entries, busyIds)
  const rows: MenuItemConstructorOptions[] = items.length
    ? items.map((item) => ({
        label: item.label,
        enabled: !!item.action && !busySession,
        click: () => {
          if (!item.action) return
          if (item.action.type === 'paste') handlers?.pasteHistory(item.action.id)
          else handlers?.retranscribe(item.action.id)
        }
      }))
    : [{ label: 'まだありません', enabled: false }]
  return [...rows, { type: 'separator' }, { label: '履歴を開く…', click: () => handlers?.openHistory() }]
}

// Overlay 側とは表記が異なるため別定義
const STATE_LABELS: Record<RecordingState, string> = {
  idle: '待機中',
  connecting: '接続中…',
  recording: '録音中●',
  finalizing: '確定処理中…',
  error: 'エラー'
}

/**
 * アイコン生成。resources/trayTemplate.png があればそれを使い、
 * 無ければ黒丸を実行時生成する。
 */
function createTrayIcon(): Electron.NativeImage {
  const base = app.isPackaged ? process.resourcesPath : app.getAppPath()
  const fromFile = nativeImage.createFromPath(join(base, 'resources', 'trayTemplate.png'))
  if (!fromFile.isEmpty()) {
    fromFile.setTemplateImage(true)
    return fromFile
  }
  return createFallbackTrayIcon()
}

/** フォールバック: 18×18 の黒丸を RGBA バッファで生成。 */
function createFallbackTrayIcon(): Electron.NativeImage {
  const size = 18
  const buffer = Buffer.alloc(size * size * 4)
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  const radius = size / 2 - 1
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inside = Math.hypot(x - cx, y - cy) <= radius
      const i = (y * size + x) * 4
      buffer[i] = 0 // R
      buffer[i + 1] = 0 // G
      buffer[i + 2] = 0 // B
      buffer[i + 3] = inside ? 255 : 0 // A
    }
  }
  const image = nativeImage.createFromBitmap(buffer, { width: size, height: size })
  image.setTemplateImage(true)
  return image
}

/** トレイを生成し、メニューのクリック動作を注入する。 */
export function initTray(trayHandlers: TrayHandlers, state: RecordingState, recording: boolean): void {
  handlers = trayHandlers
  tray = new Tray(createTrayIcon())
  updateTray(state, recording)
}

export function updateTray(state: RecordingState, recording: boolean): void {
  lastState = state
  lastRecording = recording
  if (!tray || !handlers) return
  const busySession = recording || state === 'connecting' || state === 'recording' || state === 'finalizing'
  tray.setToolTip(`Kotodama (${STATE_LABELS[state]})`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `状態: ${STATE_LABELS[state]}`, enabled: false },
      { type: 'separator' },
      { label: recording ? '録音を停止' : '録音を開始', click: () => handlers?.toggleRecording() },
      { label: '最近の結果', submenu: recentSubmenu(busySession) },
      { label: '設定…', click: () => handlers?.openSettings() },
      { type: 'separator' },
      { label: '終了', click: () => handlers?.quit() }
    ])
  )
}

/** 履歴が変わったときに、メニューを作り直す */
export function refreshTray(): void {
  updateTray(lastState, lastRecording)
}
