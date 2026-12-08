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

/** Cmd(macOS) / Ctrl(その他) と組み合わせてキーを押して離す。 */
export async function pressWithModifier(key: 'C' | 'V'): Promise<void> {
  const { keyboard, Key } = await loadNut()
  const modifier = process.platform === 'darwin' ? Key.LeftCmd : Key.LeftControl
  await keyboard.pressKey(modifier, Key[key])
  await keyboard.releaseKey(modifier, Key[key])
}
