import { clipboard } from 'electron'
import { pressWithModifier } from './keyboard'
import { ensureAccessibilityAccess } from './permissions'
import {
  cancelClipboardRestore,
  flushClipboardRestore,
  scheduleClipboardRestore,
  takeClipboardSnapshot,
  type ClipboardSnapshot
} from './clipboard-snapshot'

/**
 * 確定テキストを「現在フォーカス中のアプリのカーソル位置」へ挿入する。
 *
 * 方式: クリップボードにコピー → ネイティブのキーシミュレーションで Cmd/Ctrl+V。
 * 直接タイピング(keyboard.type)は日本語IMEや対象アプリで取りこぼし・文字化けが
 * 起きやすいため、ペースト方式を採用する。
 * 貼り付け後もクリップボードに聞き取りテキストが残る（再貼り付け可能）。
 * 設定「貼り付けたあと、クリップボードを元に戻す」が ON なら、少し待ってから貼る前の中身に戻す（補強 5）。
 *
 * macOS では「アクセシビリティ権限」が無いとキー送出が無反応になる(ハマり所No.1)。
 */

let restoreAfterPaste = false

/** 設定「貼り付けたあと、クリップボードを元に戻す」 */
export function configureClipboardRestore(on: boolean): void {
  restoreAfterPaste = on
  if (!on) cancelClipboardRestore()
}

export function isClipboardRestoreEnabled(): boolean {
  return restoreAfterPaste
}

/**
 * 貼る。before を渡すと、戻すときにその中身に戻す（音声編集では、選択を調べる前の中身）。
 * 渡さなければ、貼る直前の中身に戻す
 */
export async function injectText(text: string, before?: ClipboardSnapshot | null): Promise<void> {
  if (!text) return
  // 前の貼り付けの戻しを待っていたら、先に戻してから控える（戻す前の中身＝前に貼った文を控えないように）
  flushClipboardRestore()
  const snapshot = restoreAfterPaste ? (before ?? takeClipboardSnapshot()) : null

  // writeText は同期でペーストボードへ書き込むため、反映待ちは入れずにすぐ貼り付ける
  clipboard.writeText(text)
  await pressWithModifier('V')
  if (snapshot) scheduleClipboardRestore(snapshot, text)
}

/** 貼らずにクリップボードに入れる（利用者が自分で貼る文なので、戻さない） */
export function copyText(text: string): void {
  flushClipboardRestore()
  clipboard.writeText(text)
}

/**
 * 貼れるなら貼り、貼れない（macOS でアクセシビリティの許可がない）ならクリップボードに入れるだけにする（補強 1）。
 * 許可がないとキー送出は無反応になり、貼れたように見えて何も入らないため
 */
export async function pasteOrCopy(text: string, before?: ClipboardSnapshot | null): Promise<'pasted' | 'copied'> {
  if (!ensureAccessibilityAccess(false)) {
    console.warn('[kotodama] paste skipped: accessibility is not granted, the text is on the clipboard')
    copyText(text)
    return 'copied'
  }
  await injectText(text, before)
  return 'pasted'
}
