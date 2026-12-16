/**
 * フォーカス中アプリの「選択テキスト」を取得する。
 *
 * 方式: Cmd/Ctrl+C を送ってクリップボードに入った内容を読む。Cmd+C は選択状態を
 * 変えないため、この後に編集結果を貼り付けると選択範囲がそのまま置き換わる。
 * アクセシビリティ権限が無くキー送出が無反応な場合も、単に「選択なし」として
 * 通常の音声入力へフォールバックする。
 */
import { clipboard } from 'electron'
import { pressWithModifier } from './keyboard'
import {
  flushClipboardRestore,
  restoreClipboardSnapshot,
  takeClipboardSnapshot,
  type ClipboardSnapshot
} from './clipboard-snapshot'

/** これを超える選択は編集対象にせず通常の音声入力へフォールバックする */
const MAX_EDIT_SELECTION_LENGTH = 6000
/** キー送出からクリップボードへ反映されるまでの待ち時間 */
const CLIPBOARD_SETTLE_MS = 100

/**
 * Chromium 系アプリ（VS Code など Electron 製を含む）がページ独自の形式を書き込むクリップボード形式。
 * macOS で実際に読めることは確認済み。Windows の名前は Chromium の定義に合わせたもので未確認
 */
const CHROMIUM_CUSTOM_DATA_FORMAT =
  process.platform === 'win32' ? 'Chromium Web Custom MIME Data Format' : 'org.chromium.web-custom-data'
/**
 * VS Code 系エディタ（Cursor なども）は、選択がないときの Cmd/Ctrl+C で現在行をまるごとコピーし、
 * 独自形式 vscode-editor-data にこの印を付ける。Chromium は独自形式の中身を UTF-16LE で保存する
 */
const VSCODE_EMPTY_SELECTION_MARK = Buffer.from('"isFromEmptySelection":true', 'utf16le')

/**
 * Cmd/Ctrl+C で何か入ったが、実際には選択がなかったと判断できる場合に理由を返す。
 * エディタの「選択なしなら行をコピー」機能のせいで、ディクテーションが音声編集になるのを防ぐ。
 */
function copyWithoutSelectionReason(text: string): string | null {
  // 空行のコピー（VS Code なら "\n"）。空白だけを音声で編集することはない
  if (!text.trim()) return 'whitespace only'
  try {
    if (clipboard.readBuffer(CHROMIUM_CUSTOM_DATA_FORMAT).includes(VSCODE_EMPTY_SELECTION_MARK)) {
      return 'editor copied the current line (no selection)'
    }
  } catch {
    // 形式を読めない環境では印がないものとして扱う
  }
  return null
}

/** 見つけた選択と、選択を調べる前のクリップボードの中身 */
export interface CapturedSelection {
  text: string
  /** Cmd+C の前のクリップボード。貼り付けたあとに戻すとき（設定が ON）に使う */
  before: ClipboardSnapshot
}

/**
 * 選択テキストがあればコピーして返す。無い/長すぎる/失敗した場合は null を返し、
 * クリップボードは呼び出し前の中身（文字だけでなく画像・HTML なども）へ戻す（検出用コピーの副作用を残さない。補強 5）。
 */
export async function captureSelectionIfAny(): Promise<CapturedSelection | null> {
  // 前の貼り付けの戻しを待っていたら、先に戻す（戻す前の中身を控えないように）
  flushClipboardRestore()
  const before = takeClipboardSnapshot()
  try {
    // 「コピー前後の差分」で判定すると、選択内容が偶然クリップボードと同一だった場合に
    // 選択なしと誤判定する。クリアしてから「何か入ったか」で判定する。
    clipboard.clear()

    await pressWithModifier('C')
    await new Promise((resolve) => setTimeout(resolve, CLIPBOARD_SETTLE_MS))

    const after = clipboard.readText()
    if (after && after.length <= MAX_EDIT_SELECTION_LENGTH) {
      const reason = copyWithoutSelectionReason(after)
      if (!reason) return { text: after, before }
      console.log(`[kotodama] no selection: ${reason}`)
    }
  } catch (err) {
    console.error('[kotodama] selection capture failed:', err instanceof Error ? err.message : err)
  }
  // 選択なし / 上限超え / 失敗はすべてここを通り、元のクリップボードへ復元する
  restoreClipboardSnapshot(before)
  return null
}
