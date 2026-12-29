import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_REPLY_SECONDS, AppConfig, getDefaultConfig } from '@shared/ipc'
import { sanitizeDictionary } from '@shared/dictionary'
import { sanitizeProfiles } from '@shared/profiles'
import { sanitizeProjectFolders } from '@shared/project'
import { sanitizeHistoryMax } from '@shared/history'
import { normalizeSilentFormatPrompt } from '@shared/format'

function apiKeyPath(): string {
  return join(app.getPath('userData'), 'apikey.bin')
}

function configPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

export function saveApiKey(key: string): void {
  const trimmed = key.trim()
  if (!trimmed) return
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OSの暗号化基盤が利用できないため、APIキーを安全に保存できません。')
  }
  writeFileSync(apiKeyPath(), safeStorage.encryptString(trimmed))
}

export function loadApiKey(): string | null {
  const path = apiKeyPath()
  if (!existsSync(path)) return null
  try {
    return safeStorage.decryptString(readFileSync(path))
  } catch {
    return null
  }
}

export function hasApiKey(): boolean {
  return loadApiKey() !== null
}

export function loadConfig(): AppConfig {
  const defaults = getDefaultConfig(process.platform)
  const path = configPath()
  if (!existsSync(path)) return { ...defaults }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<AppConfig>
    const merged = { ...defaults, ...parsed }
    // 手で編集した config.json の不正な語（API がセッションごと拒否する文字など）を使わないよう落とす
    merged.dictionary = sanitizeDictionary(merged.dictionary)
    merged.projectFolders = sanitizeProjectFolders(merged.projectFolders)
    merged.historyMax = sanitizeHistoryMax(merged.historyMax)
    if (typeof merged.pasteLastHotkey !== 'string') merged.pasteLastHotkey = ''
    if (typeof merged.fixHotkey !== 'string') merged.fixHotkey = ''
    if (typeof merged.voiceFix !== 'boolean') merged.voiceFix = defaults.voiceFix
    for (const key of ['launchAtLogin', 'restoreClipboard', 'quickShortSegments', 'agentBridge', 'agentSpeak', 'formatOnSilence', 'translateEnglish'] as const) {
      if (typeof merged[key] !== 'boolean') merged[key] = defaults[key]
    }
    merged.silentFormatPrompt = normalizeSilentFormatPrompt(merged.silentFormatPrompt)
    merged.appProfiles = sanitizeProfiles(merged.appProfiles)
    if (typeof merged.sendHotkey !== 'string') merged.sendHotkey = ''
    if (merged.holdKey !== 'rightOption' && merged.holdKey !== 'rightCommand') merged.holdKey = ''
    if (!(AGENT_REPLY_SECONDS as readonly number[]).includes(merged.agentReplySeconds)) {
      merged.agentReplySeconds = defaults.agentReplySeconds
    }
    // 判定は保存ファイル側。マージ後だと defaults の rev で寄せ済みに見える。
    if (parsed.modelCatalogRev == null) {
      merged.model = defaults.model
      merged.modelCatalogRev = defaults.modelCatalogRev
      try {
        writeFileSync(path, JSON.stringify(merged, null, 2), 'utf-8')
      } catch {
        // 書けなくても今回のプロセスは寄せ後の値を使う。次回起動で再試行する。
      }
    }
    return merged
  } catch {
    return { ...defaults }
  }
}

export function saveConfig(config: Partial<AppConfig>): AppConfig {
  const merged = { ...loadConfig(), ...config }
  writeFileSync(configPath(), JSON.stringify(merged, null, 2), 'utf-8')
  return merged
}
