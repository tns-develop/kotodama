/**
 * 画面に見えている名前で、そのまま書ける（感動 D の最小の実装）。
 *
 * 録音を始めたときに前面が VS Code 系のエディタなら、ウィンドウ名から開いているプロジェクトを
 * 設定に登録したフォルダの中から選び、そのファイル名の一覧を AI 補正に渡す。
 * 「レコーディングのティーエス」が「@src/main/recording.ts」と書けるようにする。
 *
 * - ファイルは git で集める（追跡中のファイルと、無視していない新しいファイル）。数分ごとに作り直す
 * - 関数名・文字起こしのヒント（keywords）への受け渡しは後回し
 */
import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { PROJECT_FILES_MAX, folderName, type ProjectFolderStatus } from '@shared/project'
import { getFocusedWindowTitle, getFrontApp, runCommand, type FrontApp } from './front-app'

/** VS Code 系のエディタ（VS Code・Insiders・VSCodium・Cursor・Windsurf）。ほかのアプリでは使わない */
export const EDITOR_BUNDLE_IDS: ReadonlySet<string> = new Set([
  'com.microsoft.VSCode',
  'com.microsoft.VSCodeInsiders',
  'com.vscodium',
  'com.todesktop.230313mzl4w4u92',
  'com.exafunction.windsurf'
])

/** ファイルの一覧を作り直す間隔 */
const FILES_CACHE_MS = 5 * 60_000
/** git の 1 回の呼び出しの上限 */
const GIT_TIMEOUT_MS = 3000
/** 何コミット分の変更を「最近変更した」とみなすか */
const RECENT_COMMITS = 200

/** 話して指すことのないファイル（画像・音声・フォント・圧縮・ロックファイルなど） */
const SKIPPED_EXTENSIONS =
  /\.(png|jpe?g|gif|webp|bmp|ico|icns|svg|tiff?|heic|mp3|wav|m4a|aac|ogg|flac|mp4|mov|webm|avi|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|dmg|pkg|exe|msi|dll|so|dylib|node|bin|lock|map|min\.js|min\.css)$/i
const SKIPPED_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'Gemfile.lock',
  'composer.lock',
  '.DS_Store'
])

/** AI 補正に渡すプロジェクトの名前とファイル */
export interface ProjectFiles {
  /** フォルダ名（VS Code のウィンドウ名に出る名前） */
  name: string
  /** フォルダからの相対パス。作業中・最近変更したものが先 */
  files: string[]
}

/** 録音開始時に調べた結果。how はログと計測用 */
export interface ProjectResolution {
  /** 前面のアプリのバンドル ID。取れなければ null */
  app: string | null
  how:
    | 'window-title' // ウィンドウ名にフォルダ名が出ていた
    | 'only-folder' // ウィンドウ名は読めなかったが、登録が 1 つだけ
    | 'no-match' // ウィンドウ名に登録したフォルダの名前がない（別のプロジェクトを開いている）
    | 'not-editor' // 前面が VS Code 系ではない
    | 'no-app' // 前面のアプリが取れない
    | 'files-failed' // フォルダは選べたが、ファイルを集められなかった
  /** ウィンドウ名が読めなかった理由（読めたときは null） */
  titleError: string | null
  project: ProjectFiles | null
}

function isSkippedFile(path: string): boolean {
  return SKIPPED_EXTENSIONS.test(path) || SKIPPED_NAMES.has(basename(path))
}

/**
 * ウィンドウ名から、登録したフォルダを 1 つ選ぶ。VS Code のウィンドウ名は
 * 「recording.ts — kotodama — Visual Studio Code」のように区切られ、フォルダ名がその 1 つになる
 * （macOS は「 — 」、Windows は「 - 」）。同じ名前のフォルダが 2 つあれば選ばない
 */
export function matchProjectFolder(title: string, folders: readonly string[]): string | null {
  const parts = title
    .replace(/^[●•]\s*/, '') // 未保存の印
    .split(/\s+[—–-]\s+/)
    .map((part) => part.trim())
  const hits = folders.filter((folder) => parts.includes(folderName(folder)))
  return hits.length === 1 ? hits[0] : null
}

/**
 * git の場所。/usr/bin/git は開発ツール（Xcode か Command Line Tools）が入っていないと
 * インストールのダイアログを出すので、入っているときだけ使う
 */
let gitPath: Promise<string | null> | null = null

function findGit(): Promise<string | null> {
  gitPath ??= (async () => {
    if (process.platform !== 'darwin') return null
    for (const path of ['/opt/homebrew/bin/git', '/usr/local/bin/git']) {
      if (existsSync(path)) return path
    }
    if (existsSync('/usr/bin/git') && (await runCommand('/usr/bin/xcode-select', ['-p']))) return '/usr/bin/git'
    return null
  })()
  return gitPath
}

function splitNul(output: string): string[] {
  return output.split('\0').filter(Boolean)
}

type FileListResult = { ok: true; files: string[]; total: number } | { ok: false; error: string }

/**
 * フォルダのファイルを集める。作業中の新しいファイル（未追跡で無視していないもの）、最近のコミットで変更したもの、
 * 残りを浅い順、の順に並べ、PROJECT_FILES_MAX 件で切る
 */
async function collectFiles(folder: string): Promise<FileListResult> {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    return { ok: false, error: 'フォルダが見つかりません' }
  }
  const git = await findGit()
  if (!git) return { ok: false, error: 'git が見つかりません（Xcode か Command Line Tools が必要です）' }
  const gitArgs = (...args: string[]): string[] => ['-C', folder, '-c', 'core.quotepath=false', ...args]
  const [tracked, untracked, recent] = await Promise.all([
    runCommand(git, gitArgs('ls-files', '-z', '--cached'), GIT_TIMEOUT_MS),
    runCommand(git, gitArgs('ls-files', '-z', '--others', '--exclude-standard'), GIT_TIMEOUT_MS),
    runCommand(git, gitArgs('log', '--relative', `-n${RECENT_COMMITS}`, '--name-only', '--format='), GIT_TIMEOUT_MS)
  ])
  if (tracked === null) return { ok: false, error: 'git で管理しているフォルダではありません' }

  const all = new Set([...splitNul(untracked ?? ''), ...splitNul(tracked)].filter((f) => !isSkippedFile(f)))
  const rank = new Map<string, number>()
  for (const file of splitNul(untracked ?? '')) if (all.has(file) && !rank.has(file)) rank.set(file, rank.size)
  for (const file of (recent ?? '').split('\n')) {
    if (file && all.has(file) && !rank.has(file)) rank.set(file, rank.size)
  }
  const depth = (file: string): number => file.split('/').length
  const files = [...all].sort((a, b) => {
    const ra = rank.get(a) ?? Infinity
    const rb = rank.get(b) ?? Infinity
    if (ra !== rb) return ra - rb
    return depth(a) - depth(b) || a.localeCompare(b)
  })
  return { ok: true, files: files.slice(0, PROJECT_FILES_MAX), total: files.length }
}

const filesCache = new Map<string, { at: number; result: Promise<FileListResult> }>()

/** フォルダのファイル。FILES_CACHE_MS より新しい結果があれば使い回す */
function projectFiles(folder: string, now = Date.now()): Promise<FileListResult> {
  const cached = filesCache.get(folder)
  if (cached && now - cached.at < FILES_CACHE_MS) return cached.result
  const result = collectFiles(folder).catch((err): FileListResult => ({
    ok: false,
    error: err instanceof Error ? err.message : 'ファイルを集められませんでした'
  }))
  filesCache.set(folder, { at: now, result })
  return result
}

/** 設定画面に出す、フォルダの状態。いつも作り直す（登録した直後・git の状態を変えた直後に見るため） */
export async function inspectProjectFolder(folder: string): Promise<ProjectFolderStatus> {
  filesCache.delete(folder)
  const result = await projectFiles(folder)
  return result.ok ? { ok: true, files: result.files.length, total: result.total } : result
}

/**
 * 録音開始時に、前面のアプリとウィンドウ名から、AI 補正に渡すプロジェクトを決める。
 * 前面が VS Code 系で、ウィンドウ名に登録したフォルダの名前が出ていればそのフォルダ。
 * ウィンドウ名が読めないとき（アクセシビリティの許可がないなど）は、登録が 1 つだけならそれを使う。
 * 前面のアプリをほかの用途（履歴）でも取っているときは frontApp で渡す（2 回調べない）
 */
export async function resolveProject(
  folders: readonly string[],
  frontApp: Promise<FrontApp | null> = getFrontApp()
): Promise<ProjectResolution> {
  const app = await frontApp
  if (!app) return { app: null, how: 'no-app', titleError: null, project: null }
  if (!EDITOR_BUNDLE_IDS.has(app.bundleId)) {
    return { app: app.bundleId, how: 'not-editor', titleError: null, project: null }
  }
  const title = await getFocusedWindowTitle(app.pid)
  let folder: string | null
  let how: ProjectResolution['how']
  if (title.ok) {
    folder = matchProjectFolder(title.title, folders)
    how = folder ? 'window-title' : 'no-match'
  } else {
    folder = folders.length === 1 ? folders[0] : null
    how = folder ? 'only-folder' : 'no-match'
  }
  const titleError = title.ok ? null : title.reason
  if (!folder) return { app: app.bundleId, how, titleError, project: null }
  const files = await projectFiles(folder)
  if (!files.ok || !files.files.length) {
    return { app: app.bundleId, how: 'files-failed', titleError, project: null }
  }
  return { app: app.bundleId, how, titleError, project: { name: folderName(folder), files: files.files } }
}
