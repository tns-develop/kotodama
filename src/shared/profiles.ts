/**
 * アプリ別の設定（補強 9）。録音を始めたときに前面にあるアプリ（macOS のバンドル ID）で選ぶ。
 * 当てはまるものがなければ、ふだんの設定を使う。
 * 停止と同時に送信（補強 8）を許すかどうかも、ここでアプリごとに決める（誤って送ると取り消せないため）
 */
import type { CorrectionLevel } from './ipc'

/** 言語。default=ふだんの設定に従う / auto=自動判定 */
export type ProfileLanguage = 'default' | 'auto' | 'ja' | 'en'

export interface AppProfile {
  /** 当てはめるアプリ（バンドル ID。例: com.tinyspeck.slackmacgap） */
  bundleId: string
  /** 画面に出す名前（例: Slack） */
  name: string
  /** 整える強さ。default ならふだんの設定 */
  level: CorrectionLevel | 'default'
  /** このアプリで AI 補正に足す指示（例: 口語のまま、です・ます にしない） */
  instructions: string
  language: ProfileLanguage
  /** 止めるときに Shift を押していたら（または「止めて送信」のホットキー）、貼ったあとに Enter を送る */
  sendEnter: boolean
}

export const PROFILES_MAX = 30
export const PROFILE_NAME_MAX = 60
export const PROFILE_INSTRUCTIONS_MAX = 500
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,199}$/
const LEVELS = new Set(['default', 'notation', 'fillers', 'rewrite'])
const LANGUAGES = new Set(['default', 'auto', 'ja', 'en'])

export function isValidBundleId(value: string): boolean {
  return BUNDLE_ID_PATTERN.test(value)
}

/** 手で書き換えた config.json でも壊れないよう、形の崩れた項目を落とし、長すぎる文を切る */
export function sanitizeProfiles(value: unknown): AppProfile[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: AppProfile[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const v = item as Record<string, unknown>
    const bundleId = typeof v.bundleId === 'string' ? v.bundleId.trim() : ''
    if (!isValidBundleId(bundleId) || seen.has(bundleId)) continue
    seen.add(bundleId)
    const name = typeof v.name === 'string' && v.name.trim() ? v.name.trim().slice(0, PROFILE_NAME_MAX) : bundleId
    out.push({
      bundleId,
      name,
      level: typeof v.level === 'string' && LEVELS.has(v.level) ? (v.level as AppProfile['level']) : 'default',
      instructions: typeof v.instructions === 'string' ? v.instructions.slice(0, PROFILE_INSTRUCTIONS_MAX) : '',
      language:
        typeof v.language === 'string' && LANGUAGES.has(v.language) ? (v.language as ProfileLanguage) : 'default',
      sendEnter: v.sendEnter === true
    })
    if (out.length >= PROFILES_MAX) break
  }
  return out
}

export function findProfile(profiles: readonly AppProfile[], bundleId: string | null | undefined): AppProfile | null {
  if (!bundleId) return null
  return profiles.find((p) => p.bundleId === bundleId) ?? null
}

export function newProfile(bundleId: string, name: string): AppProfile {
  return { bundleId, name: name || bundleId, level: 'default', instructions: '', language: 'default', sendEnter: false }
}

/** 録音を始めたときの前面のアプリ（設定画面の「アプリを追加」の候補） */
export interface RecentApp {
  bundleId: string
  name: string
}
