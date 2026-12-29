import { BrowserWindow, dialog, ipcMain } from 'electron'
import { AppConfig, IPC, LongRecordingAction, MacPermissionKind, SetConfigResult } from '@shared/ipc'
import { hasApiKey, loadConfig, saveApiKey, saveConfig } from './store'
import {
  appendAudio,
  broadcastCurrentState,
  onAudioEnd,
  failSessionWithAudioError,
  handleLongRecordingResponse
} from './recording'
import {
  applyKeyHook,
  getActiveFixHotkey,
  getActiveHotkey,
  getActivePasteLastHotkey,
  getActiveSendHotkey,
  registerHotkeys
} from './hotkeys'
import { applyLoginItem, getLoginItemState, isLoginItemSupported } from './login-item'
import { configureClipboardRestore, copyText } from './text-injector'
import { recentApps } from './app-profiles'
import { agentBridgeStatus, configureAgentBridge, testAgentBridge } from './agent-bridge'
import { clearLearning, dismissLearned, forgetLearnedCovered, learningSummary } from './term-learning'
import { inspectProjectFolder } from './project-terms'
import { clearHistory, configureHistory, deleteHistory, historyPayload } from './history'
import { copyHistoryEntry, retranscribeHistoryEntry } from './history-actions'
import {
  closeSettingsWindow,
  currentTranslationText,
  openHistoryWindow,
  openSettingsWindow,
  resendOverlayNotice
} from './windows'
import {
  ensureMicrophoneAccess,
  getMacPermissionStatus,
  openMacPrivacyPane,
  relaunchApp,
  reportHookState,
  resetMacPermissions,
  runMacPermissionOnboarding
} from './permissions'

/** 読むときは、ログイン時の起動を OS 側の状態にする（システム設定で外されたら OFF に見える。補強 11） */
function withLoginItem(config: AppConfig): AppConfig {
  return isLoginItemSupported() ? { ...config, launchAtLogin: getLoginItemState().enabled } : config
}

/** 保存した設定を、録音以外の仕組み（クリップボードの戻し・Claude Code の窓口）に当てはめる。起動時にも呼ぶ */
export function applyRuntimeConfig(config: AppConfig): void {
  configureClipboardRestore(config.restoreClipboard)
  configureAgentBridge(config)
}

/**
 * renderer → main の IPC チャネルを登録する。
 * アプリ起動時に 1 回だけ呼び出す。双方向通信のうち main 側の受信口をここに集約する。
 */
export function registerIpcHandlers(): void {
  // --- 録音セッション（renderer がマイク PCM をストリーミング） ---

  /** 16-bit PCM チャンクを Realtime API セッションへ転送 */
  ipcMain.on(IPC.audioPcm, (_e, chunk: ArrayBuffer) => appendAudio(chunk))
  /** マイク停止後、最後の PCM の後に届く合図。停止処理中ならすぐ commit する */
  ipcMain.on(IPC.audioEnd, () => onAudioEnd())
  /** getUserMedia 失敗など、renderer 側の音声取得エラーをセッション失敗として扱う */
  ipcMain.on(IPC.audioError, (_e, message: string) => failSessionWithAudioError(message))
  /** オーバーレイ等の renderer 起動完了。現在の録音状態と、出している知らせを即座に同期する */
  ipcMain.on(IPC.rendererReady, () => {
    broadcastCurrentState()
    resendOverlayNotice()
  })
  /** 長時間録音の確認ダイアログでユーザーが「続ける / 停止」を選んだ結果 */
  ipcMain.on(IPC.longRecordingResponse, (_e, action: LongRecordingAction) => {
    handleLongRecordingResponse(action)
  })

  // --- 設定ウィンドウ ---

  ipcMain.on(IPC.openSettings, () => openSettingsWindow())
  ipcMain.on(IPC.closeSettings, () => closeSettingsWindow())

  // --- アプリ設定（invoke/handle: 戻り値あり） ---

  ipcMain.handle(IPC.getConfig, () => withLoginItem(loadConfig()))
  ipcMain.handle(IPC.setConfig, (_e, partial: Partial<AppConfig>): SetConfigResult => {
    const previous = loadConfig()
    let merged = saveConfig(partial)

    // ログイン時の起動は、OS 側の状態と違うときだけ登録し直す（補強 11）
    let loginItemError: string | null = null
    if (typeof partial.launchAtLogin === 'boolean' && isLoginItemSupported()) {
      if (partial.launchAtLogin !== getLoginItemState().enabled) loginItemError = applyLoginItem(partial.launchAtLogin)
    }

    // ホットキー文字列を OS グローバルショートカットとして再登録
    const { hotkeyOk, pasteLastOk, fixOk, sendOk } = registerHotkeys(
      merged.hotkey,
      merged.pasteLastHotkey,
      merged.fixHotkey,
      merged.sendHotkey
    )
    const activeHotkey = getActiveHotkey()
    // 登録失敗時は直前の有効キーへロールバック（activeHotkey が空文字でも有効＝Windows デフォルト）
    if (!hotkeyOk && merged.hotkey.trim() !== activeHotkey) {
      merged = saveConfig({ hotkey: activeHotkey })
    }
    const activePasteLast = getActivePasteLastHotkey()
    if (!pasteLastOk && merged.pasteLastHotkey.trim() !== activePasteLast) {
      merged = saveConfig({ pasteLastHotkey: activePasteLast })
    }
    const activeFix = getActiveFixHotkey()
    if (!fixOk && merged.fixHotkey.trim() !== activeFix) {
      merged = saveConfig({ fixHotkey: activeFix })
    }
    const activeSend = getActiveSendHotkey()
    if (!sendOk && merged.sendHotkey.trim() !== activeSend) {
      merged = saveConfig({ sendHotkey: activeSend })
    }
    // 「履歴を残す」を OFF にしたら、保存済みの履歴と音声をディスクから消す（メモリには残す）
    configureHistory(merged)

    applyKeyHook(merged)
    applyRuntimeConfig(merged)
    reportHookState()
    // 候補を辞書に入れて保存したら、その直し方はもう数えない（辞書を消しても、また直されたら候補に戻る）
    forgetLearnedCovered(merged.dictionary)
    if (!previous.doubleControl && merged.doubleControl) {
      void runMacPermissionOnboarding()
    }

    return {
      config: withLoginItem(merged),
      hotkeyOk,
      pasteLastHotkeyOk: pasteLastOk,
      fixHotkeyOk: fixOk,
      sendHotkeyOk: sendOk,
      loginItemError
    }
  })
  ipcMain.handle(IPC.loginItemGet, () => getLoginItemState())

  // --- アプリ別の設定（補強 9）。候補は録音を始めたときの前面のアプリ（メモリだけ） ---

  ipcMain.handle(IPC.recentApps, () => recentApps())

  // --- Claude Code の窓口（感動 B の試作） ---

  ipcMain.handle(IPC.agentStatus, () => agentBridgeStatus())
  ipcMain.handle(IPC.agentCopySnippet, () => {
    const snippet = agentBridgeStatus().snippet
    if (!snippet) return false
    copyText(snippet)
    return true
  })
  ipcMain.handle(IPC.agentTest, () => {
    if (agentBridgeStatus().running) testAgentBridge()
  })

  // --- 結果の履歴（補強 4）と、残した音声の文字起こしし直し（補強 1） ---

  ipcMain.on(IPC.historyOpen, () => openHistoryWindow())
  ipcMain.handle(IPC.historyList, () => historyPayload())
  ipcMain.handle(IPC.historyDelete, (_e, id: unknown) => {
    if (typeof id === 'string') deleteHistory(id)
    return historyPayload()
  })
  ipcMain.handle(IPC.historyClear, () => {
    clearHistory()
    return historyPayload()
  })
  ipcMain.handle(IPC.historyCopy, (_e, id: unknown, which: unknown) =>
    typeof id === 'string' && (which === 'text' || which === 'raw') ? copyHistoryEntry(id, which) : false
  )
  ipcMain.handle(IPC.historyRetranscribe, (_e, id: unknown) =>
    typeof id === 'string'
      ? retranscribeHistoryEntry(id, 'window')
      : { ok: false, error: '履歴の指定が正しくありません' }
  )

  // --- 選択した英語の訳文のウィンドウ ---

  ipcMain.handle(IPC.translationGet, () => currentTranslationText())

  // --- 使うほど言葉を覚える（感動 E）。候補は保存済みの辞書で絞る（画面の書きかけの辞書では、画面側でもう一度絞る） ---

  ipcMain.handle(IPC.learningSummary, () => learningSummary(loadConfig().dictionary))
  ipcMain.handle(IPC.learningDismiss, (_e, from: unknown, to: unknown) => {
    const dictionary = loadConfig().dictionary
    if (typeof from !== 'string' || typeof to !== 'string') return learningSummary(dictionary)
    return dismissLearned(from, to, dictionary)
  })
  ipcMain.handle(IPC.learningClear, () => clearLearning())

  // --- 画面に見えている名前で書ける（感動 D）。フォルダは画面の「保存」で config に入る ---

  ipcMain.handle(IPC.projectPickFolder, async (e) => {
    const options: Electron.OpenDialogOptions = {
      title: 'プロジェクトのフォルダを選ぶ',
      properties: ['openDirectory']
    }
    const parent = BrowserWindow.fromWebContents(e.sender)
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  ipcMain.handle(IPC.projectInspect, (_e, folder: unknown) =>
    typeof folder === 'string'
      ? inspectProjectFolder(folder)
      : { ok: false, error: 'フォルダの指定が正しくありません' }
  )

  // --- OpenAI API キー（OS キーチェーン等に保存） ---

  ipcMain.handle(IPC.hasApiKey, () => hasApiKey())
  ipcMain.handle(IPC.saveApiKey, (_e, key: string) => {
    saveApiKey(key)
    return true
  })

  // --- macOS プライバシー権限（他 OS では getStatus のみ null を返す） ---

  /** マイクとアクセシビリティの付与状態を取得 */
  ipcMain.handle(IPC.permissionsGetStatus, () => {
    if (process.platform !== 'darwin') return null
    return getMacPermissionStatus()
  })
  /** システム設定の該当プライバシーペインを開く */
  ipcMain.handle(IPC.permissionsOpenPane, (_e, kind: MacPermissionKind) =>
    openMacPrivacyPane(kind)
  )
  /** マイク権限ダイアログを表示し、許可をリクエスト */
  ipcMain.handle(IPC.permissionsRequestMic, () => ensureMicrophoneAccess())
  ipcMain.handle(IPC.permissionsRelaunch, () => {
    relaunchApp()
  })
  ipcMain.handle(IPC.permissionsReset, () => resetMacPermissions())
}
