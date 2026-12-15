/**
 * 画面に見えている名前で、そのまま書ける（感動 D）の、メインと設定画面で共有する型と検査。
 * 前面のアプリとウィンドウ名の取り方は main/front-app.ts、ファイルの集め方は main/project-terms.ts。
 */

/** 登録できるプロジェクトのフォルダの数 */
export const PROJECT_FOLDERS_MAX = 10

/** AI 補正に渡すファイル名の数。多いときは、作業中・最近変更したものを優先する */
export const PROJECT_FILES_MAX = 300

/** 設定画面に出す、フォルダごとの状態 */
export type ProjectFolderStatus =
  | { ok: true; /** AI 補正に渡すファイルの数 */ files: number; /** 画像などを除いたファイルの総数 */ total: number }
  | { ok: false; error: string }

/** macOS の /Users/... と Windows の C:\... のような絶対パスか */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

/** 末尾の区切りを落とす（/a/b/ と /a/b を同じフォルダとして扱う） */
function trimTrailingSeparator(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, '') : path
}

/**
 * config.json から読んだ値をフォルダの一覧として使える形にする。
 * 文字列の絶対パスだけを、重複を除いて上限まで残す
 */
export function sanitizeProjectFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const raw of value) {
    if (out.length >= PROJECT_FOLDERS_MAX) break
    if (typeof raw !== 'string') continue
    const path = trimTrailingSeparator(raw.trim())
    if (!path || !isAbsolutePath(path) || out.includes(path)) continue
    out.push(path)
  }
  return out
}

/** パスの最後の名前（フォルダ名） */
export function folderName(path: string): string {
  const trimmed = trimTrailingSeparator(path)
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || trimmed
}
