/**
 * ウィンドウ管理モジュール。worker / settings / history / translation / overlay の生成・表示・IPC送信を担う。
 */
import { join } from 'node:path'
import { BrowserWindow, screen } from 'electron'
import { IPC, OverlayNotice, ToggleRecordingPayload } from '@shared/ipc'
import { setClickListener } from './global-keys'

const RENDERER_DEV_URL = process.env['ELECTRON_RENDERER_URL']

let workerWindow: BrowserWindow | null = null
let settingsWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let historyWindow: BrowserWindow | null = null
let longRecordingDialogWindow: BrowserWindow | null = null
let translationWindow: BrowserWindow | null = null
/** 訳文のウィンドウに出している文 */
let translationText = ''
/** 録音の外でピルに出している知らせ。ピルの画面を作り直したら送り直す */
let currentNotice: OverlayNotice | null = null
let noticeTimer: ReturnType<typeof setTimeout> | null = null

function loadRenderer(win: BrowserWindow, hash = ''): void {
  if (RENDERER_DEV_URL) {
    void win.loadURL(hash ? `${RENDERER_DEV_URL}#${hash}` : RENDERER_DEV_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), hash ? { hash } : undefined)
  }
}

function preloadPath(): string {
  return join(__dirname, '../preload/index.js')
}

export function createWorkerWindow(): void {
  workerWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: preloadPath(),
      sandbox: false,
      contextIsolation: true
    }
  })
  loadRenderer(workerWindow)
}

export function openSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore()
    settingsWindow.setMenu(null)
    settingsWindow.show()
    settingsWindow.focus()
    return
  }
  settingsWindow = new BrowserWindow({
    width: 720,
    height: 620,
    // 最小幅は、サイドバーと操作部品（幅 240）が横に並んで収まる大きさ
    resizable: true,
    minWidth: 640,
    minHeight: 440,
    title: 'Kotodama 設定',
    webPreferences: {
      preload: preloadPath(),
      sandbox: false,
      contextIsolation: true
    }
  })
  settingsWindow.on('closed', () => {
    settingsWindow = null
  })
  // Windows で Alt がデフォルトメニューを開き、キー録音・入力位置を妨げるのを防ぐ
  settingsWindow.setMenu(null)
  loadRenderer(settingsWindow, 'settings')
}

export function closeSettingsWindow(): void {
  settingsWindow?.close()
}

/** 結果の履歴の画面（補強 4） */
export function openHistoryWindow(): void {
  if (historyWindow && !historyWindow.isDestroyed()) {
    if (historyWindow.isMinimized()) historyWindow.restore()
    historyWindow.show()
    historyWindow.focus()
    return
  }
  historyWindow = new BrowserWindow({
    width: 680,
    height: 620,
    resizable: true,
    minWidth: 480,
    minHeight: 360,
    title: 'Kotodama 履歴',
    webPreferences: {
      preload: preloadPath(),
      sandbox: false,
      contextIsolation: true
    }
  })
  historyWindow.on('closed', () => {
    historyWindow = null
  })
  historyWindow.setMenu(null)
  loadRenderer(historyWindow, 'history')
}

export function closeHistoryWindow(): void {
  historyWindow?.close()
}

/** 訳文のウィンドウの端をつかんでサイズを変えるとき、この幅までは外を押しても閉じない */
const TRANSLATION_EDGE_PX = 6

export function currentTranslationText(): string {
  return translationText
}

/**
 * 選択した英語の訳文を出す。元のアプリの選択とフォーカスを残すため、アクティブにせずに出す
 * （そのまま貼り付けのキーで、選択範囲を訳文に置き換えられる）。すでに開いていれば、その場所で中身だけ替える。
 * ウィンドウの外を押したら閉じる。アクティブではないので blur は来ない。画面全体のクリックを、出している間だけ見張る
 */
export function showTranslationWindow(text: string): void {
  translationText = text
  if (translationWindow && !translationWindow.isDestroyed()) {
    translationWindow.webContents.send(IPC.translationChanged, text)
    if (translationWindow.isMinimized()) translationWindow.restore()
    translationWindow.showInactive()
    return
  }
  const win = new BrowserWindow({
    width: 520,
    height: 360,
    show: false,
    resizable: true,
    minWidth: 320,
    minHeight: 180,
    alwaysOnTop: true,
    title: '日本語訳',
    webPreferences: {
      preload: preloadPath(),
      sandbox: false,
      contextIsolation: true
    }
  })
  translationWindow = win
  // フルスクリーンのブラウザなどで読んでいるときも、その上に出す
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.setMenu(null)
  win.on('closed', () => {
    setClickListener(null)
    translationWindow = null
    translationText = ''
  })
  placeNearCursor(win)
  win.once('ready-to-show', () => {
    win.showInactive()
    setClickListener(() => closeTranslationIfOutside(win))
  })
  loadRenderer(win, 'translation')
}

function closeTranslationIfOutside(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  const { x, y } = screen.getCursorScreenPoint()
  const b = win.getBounds()
  const inside =
    x >= b.x - TRANSLATION_EDGE_PX &&
    x < b.x + b.width + TRANSLATION_EDGE_PX &&
    y >= b.y - TRANSLATION_EDGE_PX &&
    y < b.y + b.height + TRANSLATION_EDGE_PX
  if (!inside) win.close()
}

function ensureOverlayWindow(): BrowserWindow {
  if (overlayWindow && !overlayWindow.isDestroyed()) return overlayWindow
  overlayWindow = new BrowserWindow({
    width: 460,
    height: 200,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: preloadPath(),
      sandbox: false,
      contextIsolation: true
    }
  })
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  overlayWindow.setIgnoreMouseEvents(true)
  overlayWindow.on('closed', () => {
    overlayWindow = null
  })
  loadRenderer(overlayWindow, 'overlay')
  return overlayWindow
}

export function showOverlay(): void {
  const win = ensureOverlayWindow()
  placeNearCursor(win)
  win.showInactive()
}

/** カーソル近傍に配置（カーソルを隠さないようオフセット）。表示を始めるときだけ配置する */
function placeNearCursor(win: BrowserWindow): void {
  const cursor = screen.getCursorScreenPoint()
  const { workArea } = screen.getDisplayNearestPoint(cursor)
  const [w, h] = win.getSize()
  // カーソル近傍に配置（カーソルを隠さないようオフセット）。開始時のみ配置。
  const clamp = (value: number, min: number, max: number): number =>
    Math.max(min, Math.min(value, max))
  const x = clamp(cursor.x + 16, workArea.x, workArea.x + workArea.width - w)
  const y = clamp(cursor.y + 20, workArea.y, workArea.y + workArea.height - h)
  win.setPosition(Math.round(x), Math.round(y))
}

/**
 * 録音の外でピルに知らせを出す（文字起こしし直した結果など）。durationMs 後に消してピルを隠す（0 なら消さない）。
 * 録音中は呼ばない（呼ぶ側が確かめる）
 */
export function showOverlayNotice(notice: OverlayNotice, durationMs: number): void {
  const win = ensureOverlayWindow()
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = null
  const wasShowing = currentNotice !== null && win.isVisible()
  currentNotice = notice
  if (!wasShowing) placeNearCursor(win)
  win.showInactive()
  win.webContents.send(IPC.overlayNotice, notice)
  if (durationMs > 0) {
    noticeTimer = setTimeout(() => {
      noticeTimer = null
      clearOverlayNotice(true)
    }, durationMs)
  }
}

/** 知らせを消す。hide なら隠す（録音を始めるときは隠さない。すぐ録音の表示に変わる） */
export function clearOverlayNotice(hide: boolean): void {
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = null
  if (!currentNotice) return
  currentNotice = null
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send(IPC.overlayNotice, null)
    if (hide) overlayWindow.hide()
  }
}

export function isOverlayNoticeShowing(): boolean {
  return currentNotice !== null
}

/** ピルの画面が読み込み直されたとき（rendererReady）に、出している知らせを送り直す */
export function resendOverlayNotice(): void {
  if (currentNotice && overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send(IPC.overlayNotice, currentNotice)
  }
}

export function hideOverlay(): void {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.hide()
}

/** 閾値経過後に録音確認ダイアログを表示する。 */
export function openLongRecordingDialog(expiresAt: number): void {
  if (longRecordingDialogWindow && !longRecordingDialogWindow.isDestroyed()) {
    longRecordingDialogWindow.close()
  }
  longRecordingDialogWindow = new BrowserWindow({
    width: 420,
    height: 160,
    resizable: false,
    alwaysOnTop: true,
    title: 'Kotodama',
    webPreferences: {
      preload: preloadPath(),
      sandbox: false,
      contextIsolation: true
    }
  })
  longRecordingDialogWindow.setMenu(null)
  longRecordingDialogWindow.on('closed', () => {
    longRecordingDialogWindow = null
  })
  loadRenderer(longRecordingDialogWindow, `long-recording?expiresAt=${expiresAt}`)
}

export function closeLongRecordingDialog(): void {
  if (longRecordingDialogWindow && !longRecordingDialogWindow.isDestroyed()) {
    longRecordingDialogWindow.close()
  }
  longRecordingDialogWindow = null
}

/** 全ウィンドウへ同一チャンネルで送信する。 */
export function broadcast(channel: string, payload?: unknown): void {
  for (const win of [workerWindow, overlayWindow, settingsWindow, historyWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

/** ピルにだけ送る（音量のように回数の多いものを、ほかの画面に送らない） */
export function sendToOverlay(channel: string, payload?: unknown): void {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.webContents.send(channel, payload)
}

/** 出している知らせ（Claude Code の知らせを出し直すかの判断に使う） */
export function currentOverlayNotice(): OverlayNotice | null {
  return currentNotice
}

/** 設定と履歴の画面にだけ送る（履歴の文を、ピルや録音用の見えないウィンドウには渡さない） */
export function sendToHistoryViews(channel: string, payload?: unknown): void {
  for (const win of [settingsWindow, historyWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

/** worker へ録音トグルを送る。 */
export function sendToggle(active: boolean): void {
  const payload: ToggleRecordingPayload = { active }
  workerWindow?.webContents.send(IPC.recordingToggle, payload)
}
