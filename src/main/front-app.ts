/**
 * 前面のアプリと、そのウィンドウ名を取る（macOS だけ。ほかの OS では null）。
 *
 * - アプリは lsappinfo で取る。追加の許可は要らない（約 10ms）
 * - ウィンドウ名は、アクセシビリティの仕組み（AX）で前面のウィンドウの名前を読む。osascript の JXA から呼ぶ（約 70ms）。
 *   kotodama がキー送出のために持っているアクセシビリティの許可だけで読め、許可がなければエラー番号が返るだけで、ダイアログは出ない
 * - nut.js の getWindowTitle は使わない。ウィンドウ一覧の名前（kCGWindowName）を読むので画面収録の許可が要り、
 *   許可がないと許可を求めるダイアログを出すため
 * - JXA は別のプロセスで動くので、万一落ちても kotodama は止まらない（ウィンドウ名が取れないだけ）
 */
import { execFile } from 'node:child_process'

/** 1 回の呼び出しの上限。前面のアプリが応答しないときに、補正を待たせ続けない */
const COMMAND_TIMEOUT_MS = 1500

export interface FrontApp {
  bundleId: string
  pid: number
  /** 表示名（例: Code、Slack）。履歴に出す。取れなければ空 */
  name: string
}

export type WindowTitleResult = { ok: true; title: string } | { ok: false; reason: string }

/** 前面のウィンドウの名前を AX で読む JXA。関数の型を明示しないと、CF の値の受け渡しで落ちることがある */
const WINDOW_TITLE_SCRIPT = `ObjC.import('Foundation')
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']])
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id *']])
function run(argv) {
  const app = $.AXUIElementCreateApplication(Number(argv[0]))
  const win = Ref()
  const err = $.AXUIElementCopyAttributeValue(app, 'AXFocusedWindow', win)
  if (err !== 0) return 'error:' + err
  const title = Ref()
  const err2 = $.AXUIElementCopyAttributeValue(win[0], 'AXTitle', title)
  if (err2 !== 0) return 'error:' + err2
  const text = ObjC.unwrap(title[0])
  return typeof text === 'string' ? 'title:' + text : 'error:no-title'
}`

/** コマンドを実行して標準出力を返す。失敗・時間切れは null */
export function runCommand(file: string, args: readonly string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : stdout)
    })
  })
}

/** lsappinfo の出力から、バンドル ID と pid と表示名を取り出す */
export function parseLsappinfo(output: string): FrontApp | null {
  const bundleId = /"CFBundleIdentifier"="([^"]*)"/.exec(output)?.[1] ?? ''
  const pid = Number(/"pid"=(\d+)/.exec(output)?.[1] ?? NaN)
  const name = /"LSDisplayName"="([^"]*)"/.exec(output)?.[1] ?? ''
  return bundleId && Number.isInteger(pid) && pid > 0 ? { bundleId, pid, name } : null
}

/** 前面のアプリ。取れなければ null */
export async function getFrontApp(): Promise<FrontApp | null> {
  if (process.platform !== 'darwin') return null
  const asn = (await runCommand('/usr/bin/lsappinfo', ['front']))?.trim()
  if (!asn) return null
  const info = await runCommand('/usr/bin/lsappinfo', ['info', '-only', 'name', '-only', 'bundleid', '-only', 'pid', asn])
  return info ? parseLsappinfo(info) : null
}

/** 前面のアプリの、フォーカスのあるウィンドウの名前 */
export async function getFocusedWindowTitle(pid: number): Promise<WindowTitleResult> {
  if (process.platform !== 'darwin') return { ok: false, reason: 'unsupported' }
  const out = await runCommand('/usr/bin/osascript', ['-l', 'JavaScript', '-e', WINDOW_TITLE_SCRIPT, String(pid)])
  if (out === null) return { ok: false, reason: 'osascript failed' }
  const line = out.replace(/\n$/, '')
  if (line.startsWith('title:')) return { ok: true, title: line.slice('title:'.length) }
  // -25211 / -25204 はアクセシビリティの許可がないとき
  return { ok: false, reason: line.startsWith('error:') ? `AX ${line.slice('error:'.length)}` : 'unexpected output' }
}
