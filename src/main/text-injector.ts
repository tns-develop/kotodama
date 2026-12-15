import { clipboard } from 'electron'
import { pressWithModifier } from './keyboard'
import { ensureAccessibilityAccess } from './permissions'

/**
 * 確定テキストを「現在フォーカス中のアプリのカーソル位置」へ挿入する。
 *
 * 方式: クリップボードにコピー → ネイティブのキーシミュレーションで Cmd/Ctrl+V。
 * 直接タイピング(keyboard.type)は日本語IMEや対象アプリで取りこぼし・文字化けが
 * 起きやすいため、ペースト方式を採用する。
 * 貼り付け後もクリップボードに聞き取りテキストが残る（再貼り付け可能）。
 *
 * macOS では「アクセシビリティ権限」が無いとキー送出が無反応になる(ハマり所No.1)。
 */
export async function injectText(text: string): Promise<void> {
  if (!text) return

  // writeText は同期でペーストボードへ書き込むため、反映待ちは入れずにすぐ貼り付ける
  clipboard.writeText(text)
  await pressWithModifier('V')
}

/**
 * 貼れるなら貼り、貼れない（macOS でアクセシビリティの許可がない）ならクリップボードに入れるだけにする（補強 1）。
 * 許可がないとキー送出は無反応になり、貼れたように見えて何も入らないため
 */
export async function pasteOrCopy(text: string): Promise<'pasted' | 'copied'> {
  if (!ensureAccessibilityAccess(false)) {
    console.warn('[kotodama] paste skipped: accessibility is not granted, the text is on the clipboard')
    clipboard.writeText(text)
    return 'copied'
  }
  await injectText(text)
  return 'pasted'
}
