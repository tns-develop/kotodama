/**
 * Electron のホットキーの書き方（CommandOrControl+Shift+R）と、キーの見張り（uiohook）で見えた打鍵を照らし合わせる。
 * 貼ったあとに押されたキーが kotodama 自身のホットキーなら、「ほかの操作」と数えないために使う（感動 C）。
 * 書き方を読めないキーは null を返す（照らし合わせられないので、ほかの操作として扱われる＝置き換えない側に倒れる）
 */

export interface KeyStroke {
  keycode: number
  meta: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
}

/** ホットキーの書き方のキー名 → uiohook のキー名（UiohookKey の名前）。英字・数字・F キーはそのまま */
const NAMED_KEYS: Record<string, string> = {
  space: 'Space',
  tab: 'Tab',
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  escape: 'Escape',
  esc: 'Escape',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  capslock: 'CapsLock',
  numlock: 'NumLock',
  scrolllock: 'ScrollLock',
  printscreen: 'PrintScreen',
  ';': 'Semicolon',
  '=': 'Equal',
  ',': 'Comma',
  '-': 'Minus',
  '.': 'Period',
  '/': 'Slash',
  '`': 'Backquote',
  '[': 'BracketLeft',
  '\\': 'Backslash',
  ']': 'BracketRight',
  "'": 'Quote'
}

/**
 * ホットキーの書き方を打鍵に直す。keys は uiohook の UiohookKey（キー名 → キーコード）。
 * 修飾キーがない・キーが 1 つでない・読めないキー名なら null
 */
export function acceleratorToStroke(
  accelerator: string,
  keys: Readonly<Record<string, number>>,
  platform: NodeJS.Platform
): KeyStroke | null {
  const tokens = accelerator.split('+').map((t) => t.trim())
  // 「+」そのもの（CommandOrControl++）は扱わない
  if (!tokens.length || tokens.some((t) => !t)) return null
  const stroke: KeyStroke = { keycode: -1, meta: false, ctrl: false, alt: false, shift: false }
  let keyName: string | null = null
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl') {
      if (platform === 'darwin') stroke.meta = true
      else stroke.ctrl = true
    } else if (lower === 'command' || lower === 'cmd' || lower === 'super' || lower === 'meta') {
      stroke.meta = true
    } else if (lower === 'control' || lower === 'ctrl') {
      stroke.ctrl = true
    } else if (lower === 'alt' || lower === 'option' || lower === 'altgr') {
      stroke.alt = true
    } else if (lower === 'shift') {
      stroke.shift = true
    } else {
      if (keyName !== null) return null
      keyName = token
    }
  }
  if (keyName === null) return null
  let name: string | undefined
  if (/^[a-z0-9]$/i.test(keyName)) name = keyName.toUpperCase()
  else if (/^f\d{1,2}$/i.test(keyName)) name = keyName.toUpperCase()
  else name = NAMED_KEYS[keyName.toLowerCase()]
  const keycode = name !== undefined ? keys[name] : undefined
  if (typeof keycode !== 'number') return null
  stroke.keycode = keycode
  return stroke
}

/** 同じ打鍵か（押していた修飾キーまで同じ） */
export function sameStroke(a: KeyStroke, b: KeyStroke): boolean {
  return (
    a.keycode === b.keycode && a.meta === b.meta && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift
  )
}
