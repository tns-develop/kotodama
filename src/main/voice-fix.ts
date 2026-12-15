/**
 * 貼ったあとも、声で直せる（感動 C の試作）。
 *
 * - 貼った文と、貼ったときの前面のアプリを覚える（直す相手）
 * - 貼ったあとのキーとクリックを見張る。kotodama 自身のホットキー・送ったキー・修飾キーだけの押下は数えない。
 *   ほかの操作があったら、取り消し（Cmd+Z）で貼った文がちょうど消えるとは言えないので、置き換えない印を付ける
 * - 直した文を届ける: 置き換えてよいときだけ Cmd+Z を送ってから貼る。それ以外はクリップボードに入れ、理由を返す
 *
 * 置き換えるのは macOS だけ。ほかの OS は前面のアプリが分からず、ターミナルで Ctrl+Z を送ると
 * 動いているプログラムが止まるので、クリップボードに入れるだけにする。
 * キーの中身は、kotodama のホットキーかどうかの照らし合わせにだけ使い、記録しない
 */
import { clipboard } from 'electron'
import { getFrontApp, type FrontApp } from './front-app'
import { isActivityWatching, setActivityListener, uiohookKeyTable, type InputActivity } from './global-keys'
import { acceleratorToStroke, sameStroke, type KeyStroke } from './key-match'
import { pressWithModifier, wasSentByKotodama } from './keyboard'
import { ensureAccessibilityAccess } from './permissions'
import { injectText } from './text-injector'

/** 置き換えない理由 */
export type FixBlock =
  | 'input'
  | 'new-recording'
  | 'selection-edit'
  | 'not-pasted'
  | 'app-changed'
  | 'unknown-app'
  | 'terminal'
  | 'not-watching'
  | 'no-access'

/** 「…ので、置き換えませんでした」の形でピルと履歴に出す */
const BLOCK_REASONS: Record<FixBlock, string> = {
  input: '貼ったあとに別の操作があったので',
  'new-recording': '貼ったあとに別の録音をしたので',
  'selection-edit': '選択範囲を書き換えた結果なので',
  'not-pasted': '前の文は貼れていなかったので',
  'app-changed': '前面のアプリが変わったので',
  'unknown-app': '貼った先のアプリを確かめられないので',
  terminal: 'ターミナルでは取り消しが効かないので',
  'not-watching': '貼ったあとの操作を見張れないので',
  'no-access': 'アクセシビリティの許可がないので'
}

/** 取り消しが効かない・Cmd+Z が別の意味になるアプリ（ターミナル） */
const TERMINAL_BUNDLE_IDS = new Set([
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'dev.warp.Warp-Stable',
  'dev.warp.Warp',
  'dev.warp.Warp-Preview',
  'net.kovidgoyal.kitty',
  'com.github.wez.wezterm',
  'org.alacritty',
  'io.alacritty',
  'com.mitchellh.ghostty',
  'co.zeit.hyper',
  'com.raphaelamorim.rio',
  'org.tabby'
])

/** 貼ってからこの間だけ、Control 1 回で直す録音を始められる（ホットキーには期限なし） */
export const FIX_TAP_WINDOW_MS = 60_000
/** 自分で送ったキー（貼り付け・取り消し）の知らせが遅れて届いても、利用者の操作と数えない時間 */
const SELF_KEY_MS = 300
/** 録音の後始末で Escape の登録を外したあと、遅れて届く Escape の知らせを数えない時間 */
const ESCAPE_GRACE_MS = 500
/** 取り消しを送ってから貼るまで待つ時間（アプリが取り消しを済ませるのを待つ） */
const UNDO_SETTLE_MS = 80

interface FixTarget {
  /** 貼った文（直す相手） */
  text: string
  /** 貼った直後の前面のアプリ */
  app: Promise<FrontApp | null>
  pastedAt: number
  /** 置き換えない理由。null なら、貼ってからほかの操作がない */
  blocked: FixBlock | null
}

export interface FixDelivery {
  replaced: boolean
  /** 置き換えなかった理由（replaced が false のとき） */
  block?: FixBlock
  /** 理由の文（「…ので」） */
  reason?: string
}

let enabled = false
let target: FixTarget | null = null
/** kotodama のホットキー（書き方）と、それを打鍵に直したもの（キーの表が要るので、使うときに作る） */
let ownAccelerators: readonly string[] = []
let ownStrokes: KeyStroke[] | null = null
/** この時刻までの Escape は kotodama の録音の中断（録音中は無限大） */
let escapeOwnedUntil = 0

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function isOwnKey(activity: KeyStroke): boolean {
  // 知らせが届くのはフックが動いているときだけなので、キーの表はここで読める
  const keys = uiohookKeyTable()
  if (!keys) return false
  if (!ownStrokes) {
    ownStrokes = ownAccelerators
      .map((a) => acceleratorToStroke(a, keys, process.platform))
      .filter((s): s is KeyStroke => s !== null)
  }
  if (ownStrokes.some((s) => sameStroke(s, activity))) return true
  if (activity.keycode === keys.Escape && Date.now() <= escapeOwnedUntil) return true
  // 貼り付け（Cmd+V）と取り消し（Cmd+Z）は kotodama が送る。選択の検出（Cmd+C）も
  if (activity.meta || activity.ctrl) {
    for (const key of ['V', 'Z', 'C'] as const) {
      if (activity.keycode === keys[key] && wasSentByKotodama(key, SELF_KEY_MS)) return true
    }
  }
  return false
}

function onActivity(activity: InputActivity): void {
  const current = target
  if (!current || current.blocked) return
  if (activity.kind === 'key' && isOwnKey(activity)) return
  current.blocked = 'input'
}

/** 設定の ON/OFF。OFF なら覚えた文も捨て、キーの見張りをやめる */
export function configureVoiceFix(on: boolean): void {
  enabled = on
  if (!on) target = null
  // 置き換えてよいかを確かめるのは macOS だけ（ほかの OS では置き換えないので、見張らない）
  setActivityListener(on && process.platform === 'darwin' ? onActivity : null)
}

/** kotodama のホットキー。貼ったあとに押されても「ほかの操作」と数えない */
export function setOwnHotkeys(accelerators: readonly string[]): void {
  ownAccelerators = [...accelerators]
  ownStrokes = null
}

/** 録音中は Escape を中断のために登録している。外したあとも少しの間は数えない */
export function setEscapeOwned(owned: boolean): void {
  escapeOwnedUntil = owned ? Number.POSITIVE_INFINITY : Date.now() + ESCAPE_GRACE_MS
}

/**
 * 結果を覚える（直す相手にする）。貼ったときは blocked なし。
 * 貼れなかった・選択範囲を書き換えたときは、直せるが置き換えない
 */
export function rememberResult(text: string, blocked: FixBlock | null = null): void {
  if (!enabled || !text) return
  target = { text, app: getFrontApp().catch(() => null), pastedAt: Date.now(), blocked }
}

/** 新しい録音を始めた。前に貼った文は、もう置き換えない（ホットキーで直せば、結果はクリップボードへ） */
export function markFixStale(block: FixBlock): void {
  if (target && !target.blocked) target.blocked = block
}

/** 設定で ON か */
export function isVoiceFixEnabled(): boolean {
  return enabled
}

/** 直す相手の文。なければ null（ホットキーから使う。期限なし） */
export function fixTargetText(): string | null {
  return enabled && target ? target.text : null
}

/** Control 1 回で直す録音を始めてよいか（貼ってからほかの操作がなく、1 分以内） */
export function canTapFix(now = Date.now()): boolean {
  return enabled && target !== null && target.blocked === null && now - target.pastedAt <= FIX_TAP_WINDOW_MS
}

async function replaceBlock(current: FixTarget | null): Promise<FixBlock | null> {
  if (!current) return 'not-pasted'
  if (current.blocked) return current.blocked
  if (process.platform !== 'darwin') return 'unknown-app'
  if (!isActivityWatching()) return 'not-watching'
  if (!ensureAccessibilityAccess(false)) return 'no-access'
  const [then, now] = await Promise.all([current.app, getFrontApp().catch(() => null)])
  // 前面のアプリを調べている間に操作があったかもしれない
  if (current.blocked) return current.blocked
  if (!then || !now) return 'unknown-app'
  if (then.pid !== now.pid) return 'app-changed'
  if (TERMINAL_BUNDLE_IDS.has(now.bundleId)) return 'terminal'
  return null
}

/**
 * 直した文を届ける。置き換えてよいときは、取り消しで貼った文を消してから貼る。
 * それ以外はクリップボードに入れて理由を返す。どちらでも、直した文を次に直す相手にする
 */
export async function deliverFix(fixed: string): Promise<FixDelivery> {
  const current = target
  const block = await replaceBlock(current)
  if (block) {
    clipboard.writeText(fixed)
    if (enabled) {
      target = { text: fixed, app: current?.app ?? Promise.resolve(null), pastedAt: Date.now(), blocked: block }
    }
    return { replaced: false, block, reason: BLOCK_REASONS[block] }
  }
  await pressWithModifier('Z')
  await sleep(UNDO_SETTLE_MS)
  await injectText(fixed)
  // 続けて直せるように、直した文を次の相手にする（貼った直後なので、ほかの操作はまだない）
  rememberResult(fixed)
  return { replaced: true }
}

/** 試験用: 覚えている相手の状態 */
export function fixTargetState(): { text: string; blocked: FixBlock | null } | null {
  return target ? { text: target.text, blocked: target.blocked } : null
}
