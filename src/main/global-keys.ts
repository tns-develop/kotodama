/**
 * 修飾キー操作を検知してコールバックを呼ぶ（Windows=Alt+Ctrl 同時押し1回、それ以外=Control ダブルタップ）。
 * - idle: 録音開始用（Windows=Alt+Ctrl 1回 / 他 OS=Control ダブルタップ）
 * - stop: 録音中の終了用（Windows=Alt+Ctrl 1回 / 他 OS=Control 1回）
 *
 * 貼ったあとに声で直す（感動 C の試作）のために、次の 2 つも受け持つ:
 * - macOS の待機中、Control 1 回（ほかのキーを挟まない）で「直す」を始める。2 回目を待つので、0.4 秒遅れて呼ぶ
 * - キーとクリックが押されたことを知らせる（修飾キーだけの押下は知らせない）。何のキーかは呼び出し側が照らし合わせに使うだけで、記録しない
 *
 * さらに:
 * - 止めるときに Shift を押していたかを知らせる（止めて送信。補強 8）
 * - 長押し録音（補強 10。macOS だけ）: 決めたキー（右の Option か右の Command）を押したら press、
 *   0.3 秒押し続けたら confirm、それより前に離した・ほかのキーを押したら cancel、確定後に離したら release を呼ぶ
 * - マウスのボタンが押されたことだけを知らせる（訳文のウィンドウの外を押したら閉じる）
 *
 * Electron の globalShortcut は単独修飾キーを登録できないため、ネイティブの
 * グローバルキーフック(uiohook-napi)で代替する。macOS ではアクセシビリティ権限が必要。
 * ネイティブモジュールのロード/起動失敗でアプリ全体を巻き込まないよう、全て try/catch でガードする。
 * フックは、上のどれかが要る間だけ動かす。
 */

import { systemPreferences } from 'electron'
import type { KeyStroke } from './key-match'

const DOUBLE_TAP_WINDOW_MS = 400
/** 長押しと見なすまでの時間（補強 10） */
export const HOLD_CONFIRM_MS = 300
const IS_WIN = process.platform === 'win32'

// uiohook-napi のキーコード
const ALT_KEYCODES = new Set([56, 3640])
const CTRL_KEYCODES = new Set([29, 3613])
/** 修飾キー（Shift・Control・Option/Alt・Command/Windows）。これだけの押下は「ほかの操作」として知らせない */
const MODIFIER_KEYCODES = new Set([29, 3613, 56, 3640, 42, 54, 3675, 3676])
const SHIFT_KEYCODES = new Set([42, 54])
/** 長押しのキーのキーコード（uiohook の表が読めないときに使う） */
const HOLD_KEYCODES: Record<HoldKeyName, number> = { rightOption: 3640, rightCommand: 3676 }
const HOLD_KEY_TABLE_NAMES: Record<HoldKeyName, string> = { rightOption: 'AltRight', rightCommand: 'MetaRight' }

export type CtrlKeyMode = 'idle' | 'stop'

/** Control の操作のときの様子。shift=止めるときに Shift を押していた */
export interface CtrlTriggerInfo {
  shift: boolean
}

export type HoldKeyName = 'rightOption' | 'rightCommand'

/** 長押しの知らせを受ける相手 */
export interface HoldHandler {
  press: () => void
  confirm: () => void
  cancel: () => void
  /** shift=離すときに Shift を押していた（止めて送信） */
  release: (info: CtrlTriggerInfo) => void
}

/** 押されたキー（修飾キーの状態つき）か、マウスのボタン */
export type InputActivity = ({ kind: 'key' } & KeyStroke) | { kind: 'mouse' }

/** 待機中の Control 1 回の扱い。armed が true のときだけ、2 回目を待ってから fire を呼ぶ */
export interface SingleTapHandler {
  armed: () => boolean
  fire: () => void
}

type HookKeyEvent = { keycode: number; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean }
type HookEvent = 'keydown' | 'keyup' | 'mousedown'
type Uiohook = {
  on(event: HookEvent, cb: (e: HookKeyEvent) => void): void
  removeAllListeners(event?: HookEvent): void
  start(): void
  stop(): void
}

let hook: Uiohook | null = null
let hookKeys: Readonly<Record<string, number>> | null = null
let running = false
/** require 失敗。モジュールが無いので再試行しない */
let uiohookLoadFailed = false
/** start 失敗。権限付与後に再試行できる */
let uiohookStartFailed = false
let mode: CtrlKeyMode = 'idle'
let lastTapAt = 0
/** Control の操作で呼ぶもの。null なら Control の操作は使わない（設定で OFF） */
let trigger: ((info: CtrlTriggerInfo) => void) | null = null
let shiftHeld = false
// 長押し（補強 10）
let holdKey: HoldKeyName | null = null
let holdHandler: HoldHandler | null = null
let holdDown = false
let holdConfirmed = false
let holdCancelled = false
let holdTimer: ReturnType<typeof setTimeout> | null = null
let singleTap: SingleTapHandler | null = null
let singleTapTimer: ReturnType<typeof setTimeout> | null = null
let activityListener: ((activity: InputActivity) => void) | null = null
let clickListener: (() => void) | null = null

// macOS: Control を押している間にほかのキーが押されたか（Control+C などは 1 回押しに数えない）
let ctrlHeld = false
let otherKeyWhileCtrl = false

// Windows: Alt+Ctrl コード用状態
let altDown = false
let ctrlDown = false
let chordEngaged = false

function loadHook(): Uiohook | null {
  if (hook) return hook
  if (uiohookLoadFailed) return null
  try {
    // 遅延 require。未対応環境でも import 時点でクラッシュさせない。
    const mod = require('uiohook-napi') as { uIOhook: Uiohook; UiohookKey?: Record<string, number> }
    hook = mod.uIOhook
    hookKeys = mod.UiohookKey ?? null
    return hook
  } catch (err) {
    uiohookLoadFailed = true
    console.error('[kotodama] uiohook load failed:', err instanceof Error ? err.message : err)
    return null
  }
}

function fireTrigger(e: HookKeyEvent): void {
  trigger?.({ shift: !!e.shiftKey || shiftHeld })
}

function holdKeycode(): number | null {
  if (!holdKey) return null
  return hookKeys?.[HOLD_KEY_TABLE_NAMES[holdKey]] ?? HOLD_KEYCODES[holdKey]
}

function clearHoldTimer(): void {
  if (holdTimer) {
    clearTimeout(holdTimer)
    holdTimer = null
  }
}

function resetHoldState(): void {
  clearHoldTimer()
  holdDown = false
  holdConfirmed = false
  holdCancelled = false
}

/** 長押しのキー・ほかのキーの押下。長押しのキーなら true（ほかの処理には回さない） */
function onHoldKeydown(e: HookKeyEvent): boolean {
  if (!holdHandler) return false
  const code = holdKeycode()
  if (code !== null && e.keycode === code) {
    // 押しっぱなしのキーリピートは数えない
    if (holdDown) return true
    holdDown = true
    holdConfirmed = false
    holdCancelled = false
    const handler = holdHandler
    handler.press()
    holdTimer = setTimeout(() => {
      holdTimer = null
      if (!holdDown || holdCancelled) return
      holdConfirmed = true
      handler.confirm()
    }, HOLD_CONFIRM_MS)
    return true
  }
  // 確定前にほかのキー（Option+文字・Command+C など）を押した。ショートカットなので録音しない
  if (holdDown && !holdConfirmed && !holdCancelled) {
    holdCancelled = true
    clearHoldTimer()
    holdHandler.cancel()
  }
  return false
}

function onHoldKeyup(e: HookKeyEvent): boolean {
  const code = holdKeycode()
  if (!holdHandler || code === null || e.keycode !== code || !holdDown) return false
  const handler = holdHandler
  const confirmed = holdConfirmed
  const cancelled = holdCancelled
  resetHoldState()
  if (confirmed) handler.release({ shift: !!e.shiftKey || shiftHeld })
  else if (!cancelled) handler.cancel()
  return true
}

function clearSingleTap(): void {
  if (singleTapTimer) {
    clearTimeout(singleTapTimer)
    singleTapTimer = null
  }
}

function resetWinChordState(): void {
  altDown = false
  ctrlDown = false
  chordEngaged = false
}

function notifyKey(e: HookKeyEvent): void {
  if (!activityListener || MODIFIER_KEYCODES.has(e.keycode)) return
  activityListener({
    kind: 'key',
    keycode: e.keycode,
    meta: !!e.metaKey,
    ctrl: !!e.ctrlKey,
    alt: !!e.altKey,
    shift: !!e.shiftKey
  })
}

function onWinKeydown(e: HookKeyEvent): void {
  if (ALT_KEYCODES.has(e.keycode)) altDown = true
  if (CTRL_KEYCODES.has(e.keycode)) ctrlDown = true
  if (altDown && ctrlDown) chordEngaged = true
}

function onWinKeyup(e: HookKeyEvent): void {
  if (ALT_KEYCODES.has(e.keycode)) altDown = false
  if (CTRL_KEYCODES.has(e.keycode)) ctrlDown = false
  if (!altDown && !ctrlDown && chordEngaged) {
    chordEngaged = false
    fireTrigger(e)
  } else if (!altDown && !ctrlDown) {
    chordEngaged = false
  }
}

function onKeydown(e: HookKeyEvent): void {
  if (SHIFT_KEYCODES.has(e.keycode)) shiftHeld = true
  if (onHoldKeydown(e)) {
    notifyKey(e)
    return
  }
  if (IS_WIN) {
    onWinKeydown(e)
  } else if (CTRL_KEYCODES.has(e.keycode)) {
    if (!ctrlHeld) otherKeyWhileCtrl = false
    ctrlHeld = true
  } else if (ctrlHeld) {
    otherKeyWhileCtrl = true
  }
  notifyKey(e)
}

function onMacKeyup(e: HookKeyEvent): void {
  if (!CTRL_KEYCODES.has(e.keycode)) return
  ctrlHeld = false
  const usedWithOtherKey = otherKeyWhileCtrl
  otherKeyWhileCtrl = false
  if (!trigger) return
  if (mode === 'stop') {
    fireTrigger(e)
    return
  }
  const now = Date.now()
  if (now - lastTapAt < DOUBLE_TAP_WINDOW_MS) {
    lastTapAt = 0
    clearSingleTap()
    fireTrigger(e)
    return
  }
  lastTapAt = now
  clearSingleTap()
  // 1 回押し（感動 C）。2 回目が来なければ呼ぶ。Control+C などの後に離した Control は数えない
  if (!usedWithOtherKey && singleTap?.armed()) {
    singleTapTimer = setTimeout(() => {
      singleTapTimer = null
      if (lastTapAt !== now) return
      lastTapAt = 0
      singleTap?.fire()
    }, DOUBLE_TAP_WINDOW_MS)
  }
}

function onKeyup(e: HookKeyEvent): void {
  if (SHIFT_KEYCODES.has(e.keycode)) shiftHeld = false
  if (onHoldKeyup(e)) return
  if (IS_WIN) {
    if (trigger) onWinKeyup(e)
    else resetWinChordState()
  } else {
    onMacKeyup(e)
  }
}

function onMousedown(): void {
  activityListener?.({ kind: 'mouse' })
  clickListener?.()
}

function removeHookListeners(h: Uiohook): void {
  try {
    h.removeAllListeners('keydown')
    h.removeAllListeners('keyup')
    h.removeAllListeners('mousedown')
  } catch {
    /* noop */
  }
}

function resetTapState(): void {
  lastTapAt = 0
  clearSingleTap()
  ctrlHeld = false
  otherKeyWhileCtrl = false
  if (IS_WIN) resetWinChordState()
}

/** フックを止めたとき。押していた長押しのキーは、離したものとして取り消す */
function abandonHold(): void {
  const handler = holdHandler
  const wasDown = holdDown
  const confirmed = holdConfirmed
  const cancelled = holdCancelled
  resetHoldState()
  shiftHeld = false
  if (handler && wasDown) {
    if (confirmed) handler.release({ shift: false })
    else if (!cancelled) handler.cancel()
  }
}

/** フックを動かす。多重起動は無視 */
function startHook(): void {
  if (running) return
  const h = loadHook()
  if (!h) return
  // 未許可のまま start すると uiohook が独自ダイアログを出し、失敗フラグが残って再試行できない
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
    uiohookStartFailed = false
    return
  }
  try {
    h.on('keydown', onKeydown)
    h.on('keyup', onKeyup)
    h.on('mousedown', onMousedown)
    h.start()
    running = true
    uiohookStartFailed = false
  } catch (err) {
    uiohookStartFailed = true
    // start 失敗時にリスナーが残ると次回起動で二重登録→二重発火するため除去する
    removeHookListeners(h)
    console.error('[kotodama] uiohook start failed:', err instanceof Error ? err.message : err)
  }
}

function stopHook(): void {
  if (!running || !hook) return
  try {
    removeHookListeners(hook)
    hook.stop()
  } catch (err) {
    console.error('[kotodama] uiohook stop failed:', err instanceof Error ? err.message : err)
  }
  running = false
  mode = 'idle'
  resetTapState()
  abandonHold()
}

/** 要るものがあればフックを動かし、なければ止める */
function syncHook(): void {
  if (trigger || activityListener || clickListener || holdHandler) startHook()
  else stopHook()
}

/** 修飾キー検知モードを切り替える。 */
export function setCtrlKeyMode(next: CtrlKeyMode): void {
  mode = next
  resetTapState()
}

/** 長押し録音のキーと、知らせを受ける相手を決める（macOS だけ。null で使わない） */
export function setHoldKey(key: HoldKeyName | null, handler: HoldHandler | null): void {
  const next = process.platform === 'darwin' && key && handler ? key : null
  if (next !== holdKey) abandonHold()
  holdKey = next
  holdHandler = next ? handler : null
  syncHook()
}

/** uiohook が稼働中か（Control の操作・キーの知らせのどちらのためでも）。 */
export function isDoubleCtrlRunning(): boolean {
  return running
}

/** uiohook の require に失敗したか。再試行しても復旧しない。 */
export function wasUiohookLoadFailed(): boolean {
  return uiohookLoadFailed
}

/** 直前の start が権限不足などで失敗したか。 */
export function wasUiohookStartFailed(): boolean {
  return uiohookStartFailed
}

/** Control の操作（ダブルタップ・録音中の 1 回）を使い始める。フックが止まっていれば動かす */
export function startDoubleCtrl(cb: (info: CtrlTriggerInfo) => void): void {
  trigger = cb
  syncHook()
}

/** Control の操作をやめる。キーの知らせが要らなければフックも止める */
export function stopDoubleCtrl(): void {
  trigger = null
  resetTapState()
  syncHook()
}

/** 待機中の Control 1 回の扱いを決める（macOS だけ。null で使わない） */
export function setSingleTapHandler(handler: SingleTapHandler | null): void {
  singleTap = IS_WIN ? null : handler
  if (!singleTap) clearSingleTap()
}

/** キーとクリックの知らせを受ける（null でやめる）。要ればフックを動かす */
export function setActivityListener(listener: ((activity: InputActivity) => void) | null): void {
  activityListener = listener
  syncHook()
}

/** マウスのボタンが押された知らせを受ける（null でやめる）。どこで押したかは渡さない。要ればフックを動かす */
export function setClickListener(listener: (() => void) | null): void {
  clickListener = listener
  syncHook()
}

/** キーの知らせを受けられる状態か（フックが動いていて、知らせを受ける相手がいる） */
export function isActivityWatching(): boolean {
  return running && activityListener !== null
}

/** uiohook のキー名 → キーコード。読み込めなければ null */
export function uiohookKeyTable(): Readonly<Record<string, number>> | null {
  loadHook()
  return hookKeys
}

/** 終了時。すべての見張りをやめてフックを止める */
export function stopKeyHook(): void {
  trigger = null
  singleTap = null
  activityListener = null
  clickListener = null
  stopHook()
  holdKey = null
  holdHandler = null
}
