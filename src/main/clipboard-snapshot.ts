/**
 * クリップボードの中身を控えて、あとで戻す（補強 5）。
 *
 * - 選択の検出（Cmd+C）でクリップボードを空にする前に控え、選択がなかったら戻す（画像をコピーしたまま録音しても消えない）
 * - 設定「貼り付けたあと、クリップボードを元に戻す」が ON なら、貼ってから少し待って戻す。
 *   待つ間にほかのアプリや利用者がクリップボードを書き換えていたら戻さない（貼った文がまだ入っているときだけ戻す）
 *
 * 戻せるのは文字・HTML・RTF・画像（とブックマーク）。Finder でコピーしたファイルや、アプリ独自の形式は戻せない
 * （Electron の clipboard.write が扱えるのはこの形式だけ。ファイルは名前の文字だけが戻る）
 */
import { clipboard, type NativeImage } from 'electron'

export interface ClipboardSnapshot {
  text: string
  html: string
  rtf: string
  image: NativeImage | null
  bookmark: { title: string; url: string } | null
  /** 控えたときに空だった */
  empty: boolean
}

/** 貼ってから戻すまで待つ時間。早すぎると、貼り付けに戻した中身が入る（アプリがクリップボードを読む前に戻してしまう） */
export const RESTORE_DELAY_MS = 700

let pending: { timer: ReturnType<typeof setTimeout>; snapshot: ClipboardSnapshot; expectText: string } | null = null

/** 今のクリップボードを控える。画像は画像の形式があるときだけ読む（読むのに時間がかかるため） */
export function takeClipboardSnapshot(): ClipboardSnapshot {
  let formats: string[] = []
  try {
    formats = clipboard.availableFormats()
  } catch {
    formats = []
  }
  const has = (prefix: string): boolean => formats.some((f) => f.startsWith(prefix))
  const text = clipboard.readText()
  const html = has('text/html') ? clipboard.readHTML() : ''
  const rtf = has('text/rtf') ? clipboard.readRTF() : ''
  let image: NativeImage | null = null
  if (has('image/')) {
    const read = clipboard.readImage()
    image = read.isEmpty() ? null : read
  }
  let bookmark: ClipboardSnapshot['bookmark'] = null
  if (process.platform !== 'linux') {
    try {
      const b = clipboard.readBookmark()
      if (b.url) bookmark = b
    } catch {
      bookmark = null
    }
  }
  return { text, html, rtf, image, bookmark, empty: !text && !html && !rtf && !image && !bookmark && formats.length === 0 }
}

/** 控えた中身に戻す */
export function restoreClipboardSnapshot(snapshot: ClipboardSnapshot): void {
  if (snapshot.empty) {
    clipboard.clear()
    return
  }
  const data: Electron.Data = {}
  if (snapshot.text) data.text = snapshot.text
  if (snapshot.html) data.html = snapshot.html
  if (snapshot.rtf) data.rtf = snapshot.rtf
  if (snapshot.image) data.image = snapshot.image
  if (snapshot.bookmark) {
    data.bookmark = snapshot.bookmark.title
    data.text ??= snapshot.bookmark.url
  }
  if (Object.keys(data).length === 0) {
    clipboard.clear()
    return
  }
  clipboard.write(data)
}

function runPending(): void {
  const job = pending
  if (!job) return
  clearTimeout(job.timer)
  pending = null
  // 待っている間にほかの中身が入っていたら、それは利用者かほかのアプリが入れたもの。上書きしない
  if (clipboard.readText() !== job.expectText) {
    console.log('[kotodama] clipboard restore skipped: the clipboard changed after the paste')
    return
  }
  restoreClipboardSnapshot(job.snapshot)
}

/** 貼ったあと、少し待ってから戻す。expectText はいま貼った文（まだ入っているときだけ戻す） */
export function scheduleClipboardRestore(snapshot: ClipboardSnapshot, expectText: string, delayMs = RESTORE_DELAY_MS): void {
  flushClipboardRestore()
  pending = { timer: setTimeout(runPending, delayMs), snapshot, expectText }
}

/** 待っている戻しがあれば、すぐ戻す（次の貼り付け・選択の検出の前に呼ぶ） */
export function flushClipboardRestore(): void {
  runPending()
}

/** 待っている戻しをやめる（結果をクリップボードに残したいとき） */
export function cancelClipboardRestore(): void {
  if (!pending) return
  clearTimeout(pending.timer)
  pending = null
}

/** 試験用: 戻しを待っているか */
export function isClipboardRestorePending(): boolean {
  return pending !== null
}
