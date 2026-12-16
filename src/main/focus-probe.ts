/**
 * 録音の前後で、前面のウィンドウとフォーカスがどこにあったかを調べる（計測ログ latency.jsonl 用）。
 * 「貼ったのに何も入らない」ときに、フォーカスがいつ・どこへ動いていたかを見られるようにする。
 *
 * - macOS: 前面のアプリ（lsappinfo。front-app.ts）。バンドル ID を残し、pid で同じかを比べる。
 *   アプリの中の部品までは見ない（AX で Electron 製のアプリの部品を読むと、そのアプリが読み上げ向けの処理を始めることがあるため）
 * - Windows: 常駐させた PowerShell から Win32 の GetForegroundWindow と GetGUIThreadInfo を呼ぶ。
 *   プロセス名・前面のウィンドウのクラス名・フォーカスのある部品のクラス名・メニューを開いているかを残し、
 *   前面のウィンドウとフォーカスのある部品のハンドルで同じかを比べる。
 *   UI Automation は使わない（Chromium 系のアプリが読み上げ向けの処理を始めることがあるため）
 * - ウィンドウ名は読まない・残さない（ファイル名や文書の名前が入るため）
 * - 調べられなかったときは「?理由」で残す。録音と貼り付けは待たせない
 *
 * Windows の PowerShell は、起動して C# を組み立てるのに数秒かかる。起動直後に用意し（warmUpFocusProbe）、
 * 用意できる前に調べたときは、遅れた結果を残さず「?starting」にする（いつの様子か分からなくなるため）
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { getFrontApp, type FrontApp } from './front-app'

/** 調べた結果。label は計測ログに出す文字、key は同じウィンドウ・部品かを比べる値 */
export type FocusProbe = { ok: true; label: string; key: string } | { ok: false; reason: string }

/** PowerShell が「用意できた」と返すまでの上限 */
const HELPER_START_TIMEOUT_MS = 20_000
/** 1 回の問い合わせの上限 */
const QUERY_TIMEOUT_MS = 1000
/** 計測ログに残す、PowerShell が止まった理由の長さの上限 */
const ERROR_MAX_CHARS = 200
/** PowerShell が落ちたときに起動し直す回数の上限（起動を繰り返して重くしない） */
const MAX_HELPER_STARTS = 3
/** GetGUIThreadInfo の flags のうち、メニューを開いている印（GUI_INMENUMODE・GUI_SYSTEMMENUMODE・GUI_POPUPMENUMODE） */
const MENU_FLAGS = 0x4 | 0x8 | 0x10

/**
 * Windows で常駐させる PowerShell。C# で Win32 を呼ぶ型を 1 回だけ組み立て、「ready」を出してから、
 * 1 行（問い合わせの番号）を読むたびに「番号<TAB>結果」を 1 行返す。標準入力が閉じたら（kotodama が終わったら）終わる。
 * 結果は ok<TAB>前面のウィンドウ<TAB>プロセス名<TAB>そのクラス名<TAB>フォーカスのある部品<TAB>そのクラス名<TAB>flags、
 * 前面のウィンドウがなければ none、調べられなければ error。C# は Windows PowerShell 5.1 の組み立て（C# 5）で通る書き方にする
 */
const WIN_HELPER_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class KotodamaFocusProbe {
  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  struct GUITHREADINFO {
    public int cbSize;
    public int flags;
    public IntPtr hwndActive;
    public IntPtr hwndFocus;
    public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner;
    public IntPtr hwndMoveSize;
    public IntPtr hwndCaret;
    public RECT rcCaret;
  }

  [DllImport("user32.dll")]
  static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  static extern int GetWindowThreadProcessId(IntPtr hWnd, out int processId);

  [DllImport("user32.dll")]
  static extern bool GetGUIThreadInfo(int threadId, ref GUITHREADINFO info);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassName(IntPtr hWnd, StringBuilder name, int maxCount);

  static string ClassOf(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "";
    StringBuilder name = new StringBuilder(256);
    return GetClassName(hWnd, name, name.Capacity) > 0 ? name.ToString() : "";
  }

  public static string Query() {
    IntPtr foreground = GetForegroundWindow();
    if (foreground == IntPtr.Zero) return "none";
    int processId;
    int threadId = GetWindowThreadProcessId(foreground, out processId);
    GUITHREADINFO info = new GUITHREADINFO();
    info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    bool ok = threadId != 0 && GetGUIThreadInfo(threadId, ref info);
    string processName = "";
    try {
      using (Process process = Process.GetProcessById(processId)) { processName = process.ProcessName; }
    } catch (Exception) { }
    return string.Join("\\t", new string[] {
      "ok",
      foreground.ToInt64().ToString(),
      processName,
      ClassOf(foreground),
      ok ? info.hwndFocus.ToInt64().ToString() : "",
      ok ? ClassOf(info.hwndFocus) : "",
      ok ? info.flags.ToString() : ""
    });
  }
}
'@
$tab = [string][char]9
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
while ($true) {
  $id = [Console]::In.ReadLine()
  if ($null -eq $id) { break }
  try { $result = [KotodamaFocusProbe]::Query() } catch { $result = 'error' }
  [Console]::Out.WriteLine($id + $tab + $result)
  [Console]::Out.Flush()
}
`

interface Helper {
  child: ChildProcess
  ready: boolean
}

let helper: Helper | null = null
let helperStarts = 0
/**
 * PowerShell が止まった・起動できなかった理由（最後の 1 つ。PowerShell のエラーの末尾を含む）。用意できたら消す。
 * Windows の配布ビルドではログを見られないので、計測ログに残して調べられるようにする
 */
let lastHelperError: string | null = null
/** 終了時に止めた。もう起動し直さない */
let stopped = false
let queryId = 0
/** 答えを待っている問い合わせ（番号 → 受け取る関数）。PowerShell が止まったら null を渡す */
const waiting = new Map<number, (fields: string[] | null) => void>()

function powershellPath(): string {
  return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** PowerShell を起動する（起動中・動いているなら何もしない）。もう起動し直さないなら false */
function ensureHelper(): boolean {
  if (helper) return true
  if (stopped || helperStarts >= MAX_HELPER_STARTS) return false
  helperStarts++
  let child: ChildProcess
  try {
    child = spawn(
      powershellPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_HELPER_SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[kotodama] focus probe: could not start PowerShell:', message)
    lastHelperError = `could not start: ${message}`.slice(0, ERROR_MAX_CHARS)
    return false
  }
  const current: Helper = { child, ready: false }
  helper = current
  let buffer = ''
  let stderr = ''
  let ended = false
  const end = (why: string): void => {
    if (ended) return
    ended = true
    clearTimeout(readyTimer)
    // 終了時に自分で止めた（stopFocusProbe）ときは、止まった理由として残さない
    if (!stopped) {
      const detail = stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''
      console.warn(`[kotodama] focus probe: the PowerShell helper stopped (${why})${detail}`)
      lastHelperError = `${why}${detail}`.replace(/\s+/g, ' ').slice(0, ERROR_MAX_CHARS)
    }
    if (helper === current) helper = null
    for (const done of waiting.values()) done(null)
    waiting.clear()
  }
  const readyTimer = setTimeout(() => {
    if (current.ready) return
    end('did not get ready in time')
    child.kill()
  }, HELPER_START_TIMEOUT_MS)
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (!current.ready) {
        if (line === 'ready') {
          current.ready = true
          lastHelperError = null
          clearTimeout(readyTimer)
          console.log('[kotodama] focus probe: the PowerShell helper is ready')
        }
        continue
      }
      const [id, ...fields] = line.split('\t')
      const done = waiting.get(Number(id))
      if (done) {
        waiting.delete(Number(id))
        done(fields)
      }
    }
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000)
  })
  // 書き込み先が閉じていた（PowerShell が落ちた）。片付けは exit で行う
  child.stdin?.on('error', () => undefined)
  child.on('error', (err) => end(err.message))
  child.on('exit', (code, signal) => end(`exit ${code ?? signal}`))
  return true
}

/** PowerShell の 1 行の答え（番号を除いた欄）を結果にする。null は PowerShell が止まった */
export function parseWindowsReply(fields: string[] | null): FocusProbe {
  if (!fields) return { ok: false, reason: 'helper-stopped' }
  const [status, foreground, processName, foregroundClass, focus, focusClass, flags] = fields
  if (status === 'none') return { ok: true, label: '(none)', key: 'none' }
  if (status !== 'ok') return { ok: false, reason: 'query-failed' }
  const menu = (Number(flags) & MENU_FLAGS) !== 0
  return {
    ok: true,
    label: `${processName || '?'}:${foregroundClass || '?'}>${focusClass || '-'}${menu ? ' menu' : ''}`,
    key: `${foreground}/${focus ?? ''}`
  }
}

function probeWindows(): Promise<FocusProbe> {
  const current = helper
  if (!current || !current.ready) {
    // 用意できる前に調べた結果は、いつの様子か分からないので残さない
    return Promise.resolve({ ok: false, reason: ensureHelper() ? 'starting' : 'unavailable' })
  }
  const id = ++queryId
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      resolve({ ok: false, reason: 'timeout' })
    }, QUERY_TIMEOUT_MS)
    waiting.set(id, (fields) => {
      clearTimeout(timer)
      resolve(parseWindowsReply(fields))
    })
    try {
      current.child.stdin?.write(`${id}\n`)
    } catch {
      waiting.delete(id)
      clearTimeout(timer)
      resolve({ ok: false, reason: 'write-failed' })
    }
  })
}

async function probeMac(frontApp?: Promise<FrontApp | null>): Promise<FocusProbe> {
  const app = await (frontApp ?? getFrontApp()).catch(() => null)
  return app ? { ok: true, label: app.bundleId || app.name || '?', key: String(app.pid) } : { ok: false, reason: 'unknown' }
}

/**
 * いまの前面の様子を調べる。macOS は、同じ時点の前面のアプリを調べ済みなら frontApp で渡す（2 回調べない）。
 * 対応していない OS では null
 */
export function probeFocus(frontApp?: Promise<FrontApp | null>): Promise<FocusProbe | null> {
  if (process.platform === 'darwin') return probeMac(frontApp)
  if (process.platform === 'win32') return probeWindows()
  return Promise.resolve(null)
}

/** 計測ログに出す文字。対応していない OS では undefined（項目を書かない） */
export function focusLabel(probe: FocusProbe | null): string | undefined {
  if (!probe) return undefined
  return probe.ok ? probe.label : `?${probe.reason}`
}

/** 2 つの時点で、前面のウィンドウ（Windows ではフォーカスのある部品も）が同じか。比べられなければ undefined */
export function sameFocus(a: FocusProbe | null, b: FocusProbe | null): boolean | undefined {
  return a?.ok && b?.ok ? a.key === b.key : undefined
}

/** PowerShell が止まった・起動できなかった理由（Windows）。なければ undefined */
export function focusProbeError(): string | undefined {
  return lastHelperError ?? undefined
}

/** 起動のあとで呼ぶ。Windows では PowerShell を先に用意して、最初の録音から調べられるようにする */
export function warmUpFocusProbe(): void {
  if (process.platform === 'win32') ensureHelper()
}

/** 終了時。PowerShell を止め、起動し直さない */
export function stopFocusProbe(): void {
  stopped = true
  const current = helper
  helper = null
  current?.child.kill()
}
