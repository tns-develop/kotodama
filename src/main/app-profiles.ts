/**
 * アプリ別の設定（補強 9）を録音に当てはめる。macOS だけ（前面のアプリが分かるのは macOS だけ）。
 *
 * - 録音を始めたときの前面のアプリ（バンドル ID）で選ぶ。当てはまらなければふだんの設定
 * - 整える強さ・言語・AI 補正に足す指示を、このセッションの設定だけ書き換える（保存した設定は変えない）
 * - 録音を始めたアプリを覚えておき（メモリだけ。12 件）、設定画面の「アプリを追加」の候補にする
 */
import type { AppConfig } from '@shared/ipc'
import { findProfile, type AppProfile, type RecentApp } from '@shared/profiles'
import type { FrontApp } from './front-app'

const RECENT_MAX = 12
/** 前面のアプリを待つ上限。lsappinfo はふつう 20ms ほど。超えたらふだんの設定で始める */
export const PROFILE_LOOKUP_TIMEOUT_MS = 300

let recent: RecentApp[] = []

/** 録音を始めたアプリを覚える。kotodama 自身（設定画面）は覚えない */
export function noteFrontApp(app: FrontApp | null): void {
  if (!app || !app.bundleId || app.pid === process.pid) return
  recent = [{ bundleId: app.bundleId, name: app.name || app.bundleId }, ...recent.filter((a) => a.bundleId !== app.bundleId)]
  if (recent.length > RECENT_MAX) recent = recent.slice(0, RECENT_MAX)
}

export function recentApps(): RecentApp[] {
  return [...recent]
}

/** 前面のアプリを待ち（上限つき）、当てはまるアプリ別の設定を返す */
export async function resolveProfile(
  profiles: readonly AppProfile[],
  frontApp: Promise<FrontApp | null>,
  timeoutMs = PROFILE_LOOKUP_TIMEOUT_MS
): Promise<AppProfile | null> {
  if (!profiles.length) return null
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn('[kotodama] app profile: front app lookup timed out')
      resolve(null)
    }, timeoutMs)
  })
  const app = await Promise.race([frontApp, timeout])
  if (timer) clearTimeout(timer)
  return findProfile(profiles, app?.bundleId)
}

/** このセッションの設定。アプリ別の設定で書き換えたもの（なければそのまま） */
export function applyProfile(config: AppConfig, profile: AppProfile | null): AppConfig {
  if (!profile) return config
  const next: AppConfig = { ...config }
  if (profile.level !== 'default') next.correctionLevel = profile.level
  if (profile.language === 'auto') next.language = ''
  else if (profile.language !== 'default') next.language = profile.language
  const extra = profile.instructions.trim()
  if (extra) {
    // ふだんの追加ルールより前に置く（長さの上限で切られるのは後ろなので、アプリの指示を残す）
    const base = config.correctionCustomPrompt.trim()
    next.correctionCustomPrompt = `（${profile.name} で使うとき）${extra}${base ? `\n${base}` : ''}`
  }
  return next
}

/** 試験用 */
export function resetRecentApps(): void {
  recent = []
}
