/** アプリ起動。トレイ常駐 + 非表示ワーカーで動作する。 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { app, type App, globalShortcut, session as electronSession } from 'electron'
import { hasApiKey, loadConfig } from './store'
import { stopKeyHook } from './global-keys'
import { IPC } from '@shared/ipc'
import { createWorkerWindow, openHistoryWindow, openSettingsWindow, sendToHistoryViews } from './windows'
import { initTray, refreshTray } from './tray'
import { closeSession, getCurrentState, isRecording, toggleRecording } from './recording'
import { applyKeyHook, registerHotkeys } from './hotkeys'
import { configureHistory, historyPayload, onHistoryChange } from './history'
import { pasteHistoryEntry, retranscribeHistoryEntry } from './history-actions'
import { applyRuntimeConfig, registerIpcHandlers } from './ipc-handlers'
import { shutdownAgentBridge } from './agent-bridge'
import { runMacPermissionOnboarding, startPermissionWatcher } from './permissions'
import { warmUpKeyboard } from './keyboard'
import { stopFocusProbe, warmUpFocusProbe } from './focus-probe'

// メインの ws / fetch は Node 既定 CA のみを見る。社内プロキシ等は system にあるので default と合成する。
setDefaultCACertificates([
  ...getCACertificates('default'),
  ...getCACertificates('system')
])

process.on('uncaughtException', (err) => console.error('[kotodama] uncaughtException:', err))
process.on('unhandledRejection', (reason) => console.error('[kotodama] unhandledRejection:', reason))

app.setName('Kotodama')
applyTagVersion()

/**
 * electron-vite は out/main/index.js を起動するので、getAppPath() は
 * リポジトリ直下にならない。scripts/ が見つかるまで親を辿る。
 */
function versionScriptPath(): string | null {
  let dir = app.getAppPath()
  while (true) {
    const script = join(dir, 'scripts', 'app-version.mjs')
    if (existsSync(script)) return script
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * 開発時だけ、最寄り git タグをアプリ版にする。
 * パッケージ後は .git が無いので、ビルド時に extraMetadata へ埋め込んだ版を使う。
 * Electron 42 の型定義に setVersion が無いが、実行時 API は残っている。
 */
function applyTagVersion(): void {
  if (app.isPackaged) return
  const script = versionScriptPath()
  if (!script) {
    console.error('[kotodama] version from tag failed: scripts/app-version.mjs が見つかりません')
    return
  }
  try {
    const version = execFileSync('node', [script], {
      cwd: dirname(dirname(script)),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (!/^\d+\.\d+\.\d+$/.test(version)) return
    ;(app as App & { setVersion(version: string): void }).setVersion(version)
  } catch (err) {
    console.error(
      '[kotodama] version from tag failed:',
      err instanceof Error ? err.message : err
    )
  }
}

const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!app.isReady()) return
    openSettingsWindow()
  })

  app.whenReady().then(() => {
    // マイクのみ許可
    electronSession.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(permission === 'media')
    })

    if (process.platform === 'darwin') app.dock?.hide()

    createWorkerWindow()

    const config = loadConfig()
    // 履歴を読む（暗号化を解く）のは、トレイのメニューを作る前
    configureHistory(config)
    initTray(
      {
        toggleRecording: () => void toggleRecording(),
        openSettings: () => openSettingsWindow(),
        quit: () => app.quit(),
        openHistory: () => openHistoryWindow(),
        recentHistory: () => {
          const { entries, busyIds } = historyPayload()
          return { entries, busyIds }
        },
        pasteHistory: (id) => void pasteHistoryEntry(id),
        retranscribe: (id) => void retranscribeHistoryEntry(id, 'tray')
      },
      getCurrentState(),
      isRecording()
    )
    // 履歴が変わったら、トレイの「最近の結果」と開いている画面（履歴・設定）を作り直す
    onHistoryChange(() => {
      refreshTray()
      sendToHistoryViews(IPC.historyChanged, historyPayload())
    })

    registerIpcHandlers()
    registerHotkeys(config.hotkey, config.pasteLastHotkey, config.fixHotkey, config.sendHotkey)
    applyKeyHook(config)
    // クリップボードの戻し（補強 5）・Claude Code の窓口（感動 B）
    applyRuntimeConfig(config)
    // 起動直後の処理と競合しないよう少し遅らせて、貼り付け用の nut.js を先読みする
    setTimeout(warmUpKeyboard, 2000)
    // Windows で前面の様子を調べる PowerShell を、最初の録音までに用意しておく（計測ログ用。起動に数秒かかる）
    setTimeout(warmUpFocusProbe, 4000)
    if (app.isPackaged) {
      void runMacPermissionOnboarding()
      startPermissionWatcher(() => applyKeyHook(loadConfig()))
    }
    console.log(
      `[kotodama] ready: tray & worker window initialized. version=${app.getVersion()}, hotkey=${config.hotkey}, apiKey=${hasApiKey() ? 'set' : 'unset'}`
    )
  })

  app.on('window-all-closed', () => {
    // トレイ常駐アプリのため、ウィンドウが閉じても終了しない
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    stopKeyHook()
    shutdownAgentBridge()
    stopFocusProbe()
    closeSession()
  })
}
