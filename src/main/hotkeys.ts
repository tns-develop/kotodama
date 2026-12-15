import { globalShortcut } from 'electron'
import type { AppConfig } from '@shared/ipc'
import { setSingleTapHandler, startDoubleCtrl, stopDoubleCtrl, type SingleTapHandler } from './global-keys'
import { isRecording, isSessionActive, onCtrlKey, startFixRecording, toggleRecording } from './recording'
import { pasteLatestResult } from './history-actions'
import { canTapFix, configureVoiceFix, fixTargetText, isVoiceFixEnabled, setOwnHotkeys } from './voice-fix'
import { showOverlayNotice } from './windows'

/**
 * ホットキー管理。録音の開始・終了と、任意の 2 つ（最後の結果をもう一度貼る〔補強 4〕・直前の結果を声で直す〔感動 C〕）。
 * 登録に失敗したら直前の有効キーへ自動復帰する。外すのは自分で登録したキーだけ（録音中の Escape は残す）
 */
let activeHotkey = ''
let activePasteLastHotkey = ''
let activeFixHotkey = ''

function tryRegister(accelerator: string, callback: () => void): boolean {
  try {
    if (globalShortcut.register(accelerator, callback)) return true
    console.error(`ホットキーの登録に失敗しました: ${accelerator}`)
  } catch (err) {
    console.error('ホットキー登録エラー:', err)
  }
  return false
}

function unregister(accelerator: string): void {
  if (!accelerator) return
  try {
    globalShortcut.unregister(accelerator)
  } catch {
    /* noop */
  }
}

/** 直前に貼った文を直す録音を始める。録音中なら止める（録音のホットキーと同じ） */
function startFix(): void {
  if (isRecording()) {
    void toggleRecording()
    return
  }
  if (isSessionActive()) return
  if (!isVoiceFixEnabled()) {
    showOverlayNotice({ text: '「貼ったあとに、声で直す」が OFF です（設定の「AI補正」→「音声編集」）', tone: 'info' }, 4000)
    return
  }
  const text = fixTargetText()
  if (!text) {
    showOverlayNotice({ text: '直せる結果がありません（声で入力して貼ったあとに使えます）', tone: 'info' }, 4000)
    return
  }
  void startFixRecording(text)
}

const onToggle = (): void => void toggleRecording()
const onPasteLast = (): void => void pasteLatestResult()

/** 貼った直後（ほかの操作をする前）の Control 1 回（macOS）。2 回目を待ってから始める */
const fixTap: SingleTapHandler = {
  armed: () => !isSessionActive() && canTapFix(),
  fire: () => {
    // 2 回目を待っている間に、ほかの操作があったかもしれない
    if (isSessionActive() || !canTapFix()) return
    const text = fixTargetText()
    if (text) void startFixRecording(text)
  }
}

/**
 * 任意のホットキーを登録し直す。録音のホットキーやほかの任意のキーと同じなら失敗にする。
 * 失敗したら直前のキーに戻す（戻せなければ未登録）
 */
function registerOptional(
  requested: string,
  previous: string,
  taken: readonly string[],
  callback: () => void
): { active: string; ok: boolean } {
  const key = requested.trim()
  if (!key) return { active: '', ok: true }
  if (!taken.includes(key) && tryRegister(key, callback)) return { active: key, ok: true }
  if (previous && previous !== key && !taken.includes(previous) && tryRegister(previous, callback)) {
    return { active: previous, ok: false }
  }
  return { active: '', ok: false }
}

/**
 * 3 つのホットキーを登録し直す。失敗したものは直前の有効キーに戻す（戻せなければ未登録）。
 * 同じキーを複数に割り当てたら、後のほう（最後の結果・声で直す）を失敗にする
 */
export function registerHotkeys(
  hotkey: string,
  pasteLastHotkey: string,
  fixHotkey: string
): { hotkeyOk: boolean; pasteLastOk: boolean; fixOk: boolean } {
  const previousHotkey = activeHotkey
  const previousPasteLast = activePasteLastHotkey
  const previousFix = activeFixHotkey
  unregister(activeHotkey)
  unregister(activePasteLastHotkey)
  unregister(activeFixHotkey)
  activeHotkey = ''
  activePasteLastHotkey = ''
  activeFixHotkey = ''

  let hotkeyOk = true
  const main = hotkey.trim()
  if (main) {
    if (tryRegister(main, onToggle)) activeHotkey = main
    else {
      hotkeyOk = false
      // 失敗時は直前のキーへ復帰し、無反応状態を避ける
      if (previousHotkey && previousHotkey !== main && tryRegister(previousHotkey, onToggle)) activeHotkey = previousHotkey
    }
  }

  const pasteLast = registerOptional(pasteLastHotkey, previousPasteLast, [activeHotkey].filter(Boolean), onPasteLast)
  activePasteLastHotkey = pasteLast.active
  const fix = registerOptional(
    fixHotkey,
    previousFix,
    [activeHotkey, activePasteLastHotkey].filter(Boolean),
    startFix
  )
  activeFixHotkey = fix.active

  // 貼ったあとに押されても、声で直すときの「ほかの操作」と数えない
  setOwnHotkeys([activeHotkey, activePasteLastHotkey, activeFixHotkey].filter(Boolean))
  return { hotkeyOk, pasteLastOk: pasteLast.ok, fixOk: fix.ok }
}

export function getActiveHotkey(): string {
  return activeHotkey
}

export function getActivePasteLastHotkey(): string {
  return activePasteLastHotkey
}

export function getActiveFixHotkey(): string {
  return activeFixHotkey
}

/**
 * キーの見張り（uiohook）を設定に合わせる。Control の操作（ダブルタップ）と、
 * 声で直す（感動 C）ための Control 1 回・貼ったあとの操作の見張り
 */
export function applyKeyHook(config: Pick<AppConfig, 'doubleControl' | 'voiceFix'>): void {
  configureVoiceFix(config.voiceFix)
  setSingleTapHandler(config.voiceFix ? fixTap : null)
  if (config.doubleControl) startDoubleCtrl(onCtrlKey)
  else stopDoubleCtrl()
}
