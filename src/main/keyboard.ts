/**
 * nut.js によるキー送出。貼り付け（text-injector）と選択コピー（selection）で共用する。
 *
 * macOS では「アクセシビリティ権限」が無いと送出が無反応になる(ハマり所No.1)。
 */

type NutModule = typeof import('@nut-tree-fork/nut-js')

let nutPromise: Promise<NutModule> | null = null

/**
 * nut.js はネイティブモジュールのため動的 import（rebuild 前でもアプリ起動は可能にする）。
 * 読み込みは一度だけ行い、以降は同じ Promise を使う。失敗時は次回また読み込みを試す。
 */
function loadNut(): Promise<NutModule> {
  if (!nutPromise) {
    nutPromise = import('@nut-tree-fork/nut-js').then((mod) => {
      mod.keyboard.config.autoDelayMs = 0
      return mod
    })
    nutPromise.catch(() => {
      nutPromise = null
    })
  }
  return nutPromise
}

/** 初回の貼り付けで読み込み時間を払わないよう、起動後に先読みする。 */
export function warmUpKeyboard(): void {
  loadNut().catch((err) => {
    console.error('[kotodama] nut.js preload failed:', err instanceof Error ? err.message : err)
  })
}

export type ModifiedKey = 'C' | 'V' | 'Z'
/** kotodama が送るキー。Enter は修飾キーなしの Return（停止と同時に送信。補強 8） */
export type SentKey = ModifiedKey | 'Enter'

/**
 * kotodama が送ったキーと時刻（直近 1 秒分）。キーの見張り（感動 C）が、自分で送ったキーを利用者の操作と数えないために使う。
 * 取り消し（Z）のすぐ後に貼り付け（V）を送るので、最後の 1 つだけでなく並べて持つ
 */
const SENT_KEEP_MS = 1000
let sent: { key: SentKey; at: number }[] = []

function recordSent(key: SentKey): void {
  const now = Date.now()
  sent = sent.filter((k) => now - k.at <= SENT_KEEP_MS)
  sent.push({ key, at: now })
}

/** Cmd(macOS) / Ctrl(その他) と組み合わせてキーを押して離す。 */
export async function pressWithModifier(key: ModifiedKey): Promise<void> {
  const { keyboard, Key } = await loadNut()
  const modifier = process.platform === 'darwin' ? Key.LeftCmd : Key.LeftControl
  recordSent(key)
  await keyboard.pressKey(modifier, Key[key])
  await keyboard.releaseKey(modifier, Key[key])
}

/** Return（Enter）を押して離す。テンキーの Enter ではなく、ふつうの Return キー */
export async function pressEnter(): Promise<void> {
  const { keyboard, Key } = await loadNut()
  recordSent('Enter')
  await keyboard.pressKey(Key.Return)
  await keyboard.releaseKey(Key.Return)
}

/** withinMs 以内に kotodama が送ったキーか */
export function wasSentByKotodama(key: SentKey, withinMs: number, now = Date.now()): boolean {
  return sent.some((k) => k.key === key && now - k.at >= 0 && now - k.at <= withinMs)
}
