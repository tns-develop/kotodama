import { globalShortcut } from 'electron'
import { startDoubleCtrl, stopDoubleCtrl } from './global-keys'
import { onCtrlKey, toggleRecording } from './recording'
import { pasteLatestResult } from './history-actions'

/**
 * ホットキー管理。録音の開始・終了と、最後の結果をもう一度貼る（補強 4、任意）の 2 つ。
 * 登録に失敗したら直前の有効キーへ自動復帰する。外すのは自分で登録したキーだけ（録音中の Escape は残す）
 */
let activeHotkey = ''
let activePasteLastHotkey = ''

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

const onToggle = (): void => void toggleRecording()
const onPasteLast = (): void => void pasteLatestResult()

/**
 * 2 つのホットキーを登録し直す。失敗したものは直前の有効キーに戻す（戻せなければ未登録）。
 * 同じキーを 2 つに割り当てたら、最後の結果のほうを失敗にする
 */
export function registerHotkeys(hotkey: string, pasteLastHotkey: string): { hotkeyOk: boolean; pasteLastOk: boolean } {
  const previousHotkey = activeHotkey
  const previousPasteLast = activePasteLastHotkey
  unregister(activeHotkey)
  unregister(activePasteLastHotkey)
  activeHotkey = ''
  activePasteLastHotkey = ''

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

  let pasteLastOk = true
  const pasteLast = pasteLastHotkey.trim()
  if (pasteLast) {
    if (pasteLast !== activeHotkey && tryRegister(pasteLast, onPasteLast)) activePasteLastHotkey = pasteLast
    else {
      pasteLastOk = false
      if (
        previousPasteLast &&
        previousPasteLast !== pasteLast &&
        previousPasteLast !== activeHotkey &&
        tryRegister(previousPasteLast, onPasteLast)
      ) {
        activePasteLastHotkey = previousPasteLast
      }
    }
  }
  return { hotkeyOk, pasteLastOk }
}

export function getActiveHotkey(): string {
  return activeHotkey
}

export function getActivePasteLastHotkey(): string {
  return activePasteLastHotkey
}

export function applyDoubleControl(enabled: boolean): void {
  if (enabled) startDoubleCtrl(onCtrlKey)
  else stopDoubleCtrl()
}
