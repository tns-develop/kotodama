/**
 * Claude Code の作業が終わったら知らせを受け、声で返事できるようにする（感動 B の試作）。
 *
 * - 手元だけで受ける窓口（127.0.0.1、合言葉つき）を開く。Claude Code の Stop フックから curl で知らせが届く
 * - 知らせを受けたら、最後の返答の 1 文目を読み上げ（macOS の say）、ピルに出す
 * - 返事を待つ間（既定 25 秒）に録音を始めると「返事」の録音になる。文字起こしした返事を、フックの答え
 *   {"decision":"block","reason":"<返事>"} として返す。Claude Code は止まらずに続ける。返事がなければ {} を返し、普通に終わる
 * - 新しい知らせが来たら、前の知らせには {} を返す（返事は新しいほうに向ける）
 * - Notification フック（許可待ちなど）は読み上げてピルに出すだけ。答えない（許可の確認に声で答えない）
 *
 * 窓口の守り: 127.0.0.1 だけで待ち受ける / 合言葉（Authorization: Bearer）が合わなければ断る /
 * ブラウザから送られた要求（Origin あり）と、Host が 127.0.0.1・localhost でない要求（DNS rebinding）は断る / 本文は 1MB まで。
 * 合言葉と待ち受けるポートは userData/agent-bridge.json（本人だけ読める 0600）に置く。フックの設定例には合言葉を書き込まず、
 * フックが実行のたびにこのファイルから読む（設定ファイルに合言葉を残さない。ファイルがなければ何もしない）。
 * ログには、返答や返事の中身を出さない（長さだけ）
 */
import { execFile, type ChildProcess } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { app } from 'electron'
import type { AgentBridgeStatus, AppConfig } from '@shared/ipc'
import { isSessionActive } from './recording'
import { clearOverlayNotice, showOverlayNotice } from './windows'

export const DEFAULT_AGENT_PORT = 47823
const BODY_LIMIT_BYTES = 1_000_000
/**
 * 1 つの知らせを持っておく上限。フックの curl は 120 秒で切る（-m 120）ので、その前に必ず答える。
 * 返事の録音中でも、これを過ぎたら {} を返す（返事はクリップボードに入れる）
 */
const HARD_CAP_MS = 110_000
/** 返事の録音を途中でやめた（Esc・聞き取れなかった）とき、もう一度待つ最短の時間 */
const RETRY_MIN_MS = 8000
const SUMMARY_MAX_CHARS = 80
const NOTIFICATION_NOTICE_MS = 6000
const DEFAULT_SUMMARY = '作業が終わりました'

export interface ReplyClaim {
  id: number
  /** 返事の相手（例: Claude Code（kotodama）） */
  label: string
}

/** 返事を渡せたか。test は「試す」ボタンの知らせへの返事 */
export type ReplyDelivery = 'delivered' | 'test' | 'gone'

interface Prompt {
  id: number
  label: string
  summary: string
  /** 返事を待つ締切（エポック ms） */
  deadline: number
  hardDeadline: number
  timer: ReturnType<typeof setTimeout> | null
  hardTimer: ReturnType<typeof setTimeout> | null
  /** 返事の録音が始まった */
  claimed: boolean
  /** 録音が始まったときの残り時間（録音をやめたら、また待つ） */
  remainingMs: number
  test: boolean
  respond: (body: Record<string, unknown>) => void
}

interface BridgeFile {
  token: string
  port: number
}

let enabled = false
let speakEnabled = true
let replySeconds = 25
let replyHint = '録音を始めると返事になります'
let server: Server | null = null
let listeningPort: number | null = null
let startError: string | null = null
let bridge: BridgeFile | null = null
let prompt: Prompt | null = null
let promptSeq = 0
let speech: ChildProcess | null = null

function bridgeFilePath(): string {
  return join(app.getPath('userData'), 'agent-bridge.json')
}

/** 合言葉とポートを読む。なければ作る（本人だけ読める 0600） */
function loadBridgeFile(): BridgeFile {
  const path = bridgeFilePath()
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<BridgeFile>
      const token = typeof parsed.token === 'string' && /^[0-9a-f]{32,128}$/.test(parsed.token) ? parsed.token : null
      const port =
        typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= 1024 && parsed.port <= 65535
          ? parsed.port
          : DEFAULT_AGENT_PORT
      if (token) return { token, port }
    } catch {
      // 壊れていたら作り直す
    }
  }
  const created: BridgeFile = { token: randomBytes(24).toString('hex'), port: DEFAULT_AGENT_PORT }
  writeFileSync(path, JSON.stringify(created, null, 2), { encoding: 'utf-8', mode: 0o600 })
  return created
}

/** 断る理由。通してよければ null（試験できるよう、要求のヘッダーだけで決める） */
export function rejectReason(headers: IncomingHttpHeaders, port: number, token: string): 'origin' | 'host' | 'auth' | null {
  // ブラウザのページからの要求には Origin が付く。curl やフックからは付かない
  if (headers.origin !== undefined) return 'origin'
  const host = headers.host ?? ''
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'host'
  const auth = headers.authorization ?? ''
  const expected = Buffer.from(`Bearer ${token}`)
  const given = Buffer.from(auth)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'auth'
  return null
}

/** マークダウンとコードを外して 1 行の文にする。dropHeadings なら見出しの行を捨てる */
function plainText(message: string, dropHeadings: boolean): string {
  return message
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+(.*)$/gm, dropHeadings ? '' : '$1')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, ' ')
    .replace(/(\*\*|__|\*|_|~~)(\S[\s\S]*?\S|\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 最後の返答を、読み上げとピル用の 1 文にする（マークダウンとコードを外し、1 文目を 80 文字まで）。
 * 見出し（## 結果 など）は、ほかに本文があれば読まない
 */
export function summarizeAssistantMessage(message: string): string {
  const plain = plainText(message, true) || plainText(message, false)
  if (!plain) return DEFAULT_SUMMARY
  const first = /^.+?(?:[。！？!?]|\.(?=\s|$))/.exec(plain)?.[0] ?? plain
  const chars = [...first.trim()]
  return chars.length > SUMMARY_MAX_CHARS ? `${chars.slice(0, SUMMARY_MAX_CHARS - 1).join('')}…` : chars.join('')
}

/** シェルの二重引用符の中に置けるようにする */
function shellDoubleQuoted(text: string): string {
  return text.replace(/[\\"$`]/g, (c) => `\\${c}`)
}

/** 合言葉のファイルの場所を、フックのシェルで書く形にする。ホームの下なら $HOME からの道（ユーザー名を設定例に出さない） */
function tokenFileForShell(tokenFile: string, home: string): string {
  const rel = relative(home, tokenFile)
  if (home && rel && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel)) {
    return `"$HOME/${shellDoubleQuoted(rel.split(sep).join('/'))}"`
  }
  return `"${shellDoubleQuoted(tokenFile)}"`
}

/**
 * ~/.claude/settings.json に入れるフックの設定例。合言葉は書き込まず、実行のたびに合言葉のファイルから合言葉とポートを読む。
 * ファイルがない（窓口を一度も ON にしていない）・合言葉が読めないときは、curl も呼ばずに何も出さずに終わる
 */
export function buildHookSnippet(tokenFile: string, home: string = homedir()): string {
  const read =
    `f=${tokenFileForShell(tokenFile, home)}; ` +
    `t=$(sed -n 's/.*"token": *"\\([0-9a-f]*\\)".*/\\1/p' "$f" 2>/dev/null); ` +
    `p=$(sed -n 's/.*"port": *\\([0-9]*\\).*/\\1/p' "$f" 2>/dev/null); ` +
    `[ -n "$t" ] || exit 0; `
  const curl = (path: string, maxSec: number, quiet: boolean): string =>
    `${read}curl -sf -m ${maxSec} -X POST -H "Authorization: Bearer $t" -H 'Content-Type: application/json' --data-binary @- "http://127.0.0.1:\${p:-${DEFAULT_AGENT_PORT}}${path}"${quiet ? ' >/dev/null' : ''} || true`
  return JSON.stringify(
    {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: curl('/claude/stop', 120, false), timeout: 130 }] }],
        Notification: [{ hooks: [{ type: 'command', command: curl('/claude/notification', 5, true), timeout: 10 }] }]
      }
    },
    null,
    2
  )
}

function projectLabel(cwd: unknown): string {
  const name = typeof cwd === 'string' && cwd.trim() ? basename(cwd.trim()) : ''
  return name ? `Claude Code（${name}）` : 'Claude Code'
}

/** 読み上げる。前の読み上げは止める。macOS だけ */
function speak(text: string): void {
  if (!speakEnabled || process.platform !== 'darwin') return
  stopSpeaking()
  // 先頭の - をオプションと読まれないよう外す。引数で渡すので、シェルには通らない
  const message = text.replace(/^[-\s]+/, '')
  if (!message) return
  const run = (args: string[], fallback: boolean): void => {
    const child = execFile('/usr/bin/say', args, (err) => {
      if (speech === child) speech = null
      // 日本語の声（Kyoko）が入っていなければ、既定の声で読む
      if (err && fallback && !child.killed) run([message], false)
    })
    speech = child
  }
  run(['-v', 'Kyoko', message], true)
}

/** 読み上げを止める（録音を始めたら、読み上げがマイクに入らないように） */
export function stopSpeaking(): void {
  const child = speech
  speech = null
  if (child && child.exitCode === null) child.kill()
}

function showPrompt(p: Prompt): void {
  showOverlayNotice({ title: p.label, text: p.summary, tone: 'info', expiresAt: p.deadline, hint: replyHint }, 0)
}

function clearTimers(p: Prompt): void {
  if (p.timer) clearTimeout(p.timer)
  if (p.hardTimer) clearTimeout(p.hardTimer)
  p.timer = null
  p.hardTimer = null
}

function armTimer(p: Prompt): void {
  if (p.timer) clearTimeout(p.timer)
  p.timer = null
  if (p.claimed) return
  p.timer = setTimeout(() => resolvePrompt(p, {}, 'timeout'), Math.max(0, Math.min(p.deadline, p.hardDeadline) - Date.now()))
}

/** 知らせに答えて終える。出しているピルも消す（録音中でなければ） */
function resolvePrompt(p: Prompt, body: Record<string, unknown>, why: string): void {
  if (prompt !== p) return
  prompt = null
  clearTimers(p)
  p.respond(body)
  console.log(`[kotodama] agent bridge: prompt #${p.id} ${why}`)
  if (!isSessionActive()) clearOverlayNotice(true)
}

function openPrompt(label: string, summary: string, test: boolean, respond: Prompt['respond']): Prompt {
  if (prompt) resolvePrompt(prompt, {}, 'replaced by a newer one')
  const now = Date.now()
  const p: Prompt = {
    id: ++promptSeq,
    label,
    summary,
    deadline: now + replySeconds * 1000,
    hardDeadline: now + HARD_CAP_MS,
    timer: null,
    hardTimer: null,
    claimed: false,
    remainingMs: replySeconds * 1000,
    test,
    respond
  }
  prompt = p
  armTimer(p)
  p.hardTimer = setTimeout(() => resolvePrompt(p, {}, 'hit the hard limit'), HARD_CAP_MS)
  console.log(`[kotodama] agent bridge: prompt #${p.id} (${summary.length} chars), waiting ${replySeconds}s for a reply`)
  // 録音中なら読み上げない（マイクに入る）。録音が終わったら出す（onOverlayFree）
  if (!isSessionActive()) {
    showPrompt(p)
    speak(label === 'Claude Code' ? summary : `${label.replace(/^Claude Code（(.*)）$/, '$1')}、${summary}`)
  }
  return p
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT_BYTES) {
        reject(new Error('too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf-8')
        resolve(text.trim() ? JSON.parse(text) : {})
      } catch {
        reject(new Error('not json'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const file = bridge
  if (!file || !enabled) return sendJson(res, 503, {})
  if (req.method !== 'POST') return sendJson(res, 405, {})
  const why = rejectReason(req.headers, file.port, file.token)
  if (why) {
    console.warn(`[kotodama] agent bridge: rejected a request (${why})`)
    return sendJson(res, why === 'auth' ? 401 : 403, {})
  }
  const path = (req.url ?? '').split('?')[0]
  if (path !== '/claude/stop' && path !== '/claude/notification') return sendJson(res, 404, {})
  let body: unknown
  try {
    body = await readBody(req)
  } catch (err) {
    return sendJson(res, 400, { error: err instanceof Error ? err.message : 'bad request' })
  }
  const input = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const label = projectLabel(input.cwd)

  if (path === '/claude/notification') {
    const message = typeof input.message === 'string' ? summarizeAssistantMessage(input.message) : ''
    // 返事を待っている知らせがあれば、そちらを出したままにする
    if (message && !prompt && !isSessionActive()) {
      showOverlayNotice({ title: label, text: message, tone: 'info' }, NOTIFICATION_NOTICE_MS)
      speak(message)
    }
    return sendJson(res, 200, {})
  }

  const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : ''
  const p = openPrompt(label, summarizeAssistantMessage(last), false, (answer) => sendJson(res, 200, answer))
  // フックが待つのをやめた（Claude Code を止めた・curl の時間切れ）。答える相手がいないので、知らせを消す
  res.on('close', () => {
    if (!res.writableFinished && prompt === p) resolvePrompt(p, {}, 'was abandoned by the hook')
  })
}

function startServer(): void {
  if (server) return
  try {
    bridge = loadBridgeFile()
  } catch (err) {
    startError = '合言葉のファイルを作れませんでした'
    console.error('[kotodama] agent bridge: could not prepare the token file:', err instanceof Error ? err.message : err)
    return
  }
  const port = bridge.port
  const s = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[kotodama] agent bridge: request failed:', err instanceof Error ? err.message : err)
      sendJson(res, 500, {})
    })
  })
  s.on('error', (err: NodeJS.ErrnoException) => {
    startError = err.code === 'EADDRINUSE' ? `ポート ${port} がほかのアプリに使われています` : '窓口を開けませんでした'
    console.error(`[kotodama] agent bridge: could not listen on 127.0.0.1:${port}: ${err.code ?? err.message}`)
    listeningPort = null
    if (server === s) server = null
  })
  s.listen(port, '127.0.0.1', () => {
    listeningPort = port
    startError = null
    console.log(`[kotodama] agent bridge: listening on 127.0.0.1:${port}`)
  })
  server = s
}

function stopServer(): void {
  if (prompt) resolvePrompt(prompt, {}, 'closed (the bridge was turned off)')
  stopSpeaking()
  server?.close()
  server = null
  listeningPort = null
}

/** 設定に合わせて窓口を開く・閉じる */
export function configureAgentBridge(
  config: Pick<AppConfig, 'agentBridge' | 'agentSpeak' | 'agentReplySeconds' | 'doubleControl' | 'hotkey'>
): void {
  enabled = config.agentBridge
  speakEnabled = config.agentSpeak
  replySeconds = config.agentReplySeconds
  replyHint =
    config.doubleControl && process.platform === 'darwin'
      ? 'Control を 2 回押して返事（返事しなければ、そのまま終わります）'
      : config.doubleControl && process.platform === 'win32'
        ? 'Alt+Ctrl で返事（返事しなければ、そのまま終わります）'
        : config.hotkey
          ? `${config.hotkey} で返事（返事しなければ、そのまま終わります）`
          : '録音を始めると返事になります'
  if (enabled) startServer()
  else {
    stopServer()
    startError = null
  }
}

export function agentBridgeStatus(): AgentBridgeStatus {
  const running = enabled && listeningPort !== null
  return {
    enabled,
    running,
    port: listeningPort ?? bridge?.port ?? null,
    error: enabled ? startError : null,
    // 合言葉は入らないので、窓口が OFF でも出す（先にフックを入れておける）
    snippet: buildHookSnippet(bridgeFilePath())
  }
}

/** 返事を待っている知らせがあれば、この録音を返事にする（録音を始めるときに呼ぶ）。なければ null */
export function claimReply(): ReplyClaim | null {
  const p = prompt
  if (!p || p.claimed) return null
  p.claimed = true
  p.remainingMs = Math.max(0, p.deadline - Date.now())
  armTimer(p)
  return { id: p.id, label: p.label }
}

/** 返事を渡す。知らせがもう終わっていたら gone（呼ぶ側がクリップボードに入れる） */
export function deliverReply(claim: ReplyClaim, text: string): ReplyDelivery {
  const p = prompt
  if (!p || p.id !== claim.id) return 'gone'
  if (p.test) {
    resolvePrompt(p, {}, 'got a test reply')
    return 'test'
  }
  console.log(`[kotodama] agent bridge: replying to prompt #${p.id} (${text.length} chars)`)
  resolvePrompt(p, { decision: 'block', reason: text }, 'got a reply')
  return 'delivered'
}

/** 返事の録音が、返事を渡さずに終わった（Esc・聞き取れなかった）。残りの時間（最短 8 秒）だけ、また待つ */
export function releaseReply(claim: ReplyClaim): void {
  const p = prompt
  if (!p || p.id !== claim.id || !p.claimed) return
  p.claimed = false
  p.deadline = Math.min(p.hardDeadline, Date.now() + Math.max(p.remainingMs, RETRY_MIN_MS))
  armTimer(p)
}

/** 録音が終わり、ピルが空いた。返事を待っている知らせがあれば出し直す（delayMs はエラー表示を見せる時間） */
export function onOverlayFree(delayMs: number): void {
  const p = prompt
  if (!p || p.claimed) return
  setTimeout(() => {
    if (prompt === p && !p.claimed && !isSessionActive()) showPrompt(p)
  }, delayMs)
}

/** 返事を待っている知らせがあるか */
export function hasPendingPrompt(): boolean {
  return prompt !== null && !prompt.claimed
}

/** 設定画面の「試す」。Claude Code の代わりに知らせを出す。返事はピルに出すだけで、どこにも送らない */
export function testAgentBridge(): void {
  openPrompt('Claude Code（試し）', 'kotodama の窓口の試しです。返事をしてみてください。', true, () => {})
}

/** 終了時 */
export function shutdownAgentBridge(): void {
  enabled = false
  stopServer()
}
