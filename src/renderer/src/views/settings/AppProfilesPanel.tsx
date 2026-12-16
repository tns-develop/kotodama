import { useEffect, useState } from 'react'
import type { CorrectionLevel } from '@shared/ipc'
import {
  PROFILE_INSTRUCTIONS_MAX,
  PROFILE_NAME_MAX,
  PROFILES_MAX,
  isValidBundleId,
  newProfile,
  type AppProfile,
  type ProfileLanguage,
  type RecentApp
} from '@shared/profiles'
import { SelectRow, SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

const LEVEL_OPTIONS: ReadonlyArray<{ value: CorrectionLevel | 'default'; label: string }> = [
  { value: 'default', label: 'ふだんの設定' },
  { value: 'notation', label: '表記だけ' },
  { value: 'fillers', label: 'フィラー除去' },
  { value: 'rewrite', label: '文を整える' }
]

const LANGUAGE_OPTIONS: ReadonlyArray<{ value: ProfileLanguage; label: string }> = [
  { value: 'default', label: 'ふだんの設定' },
  { value: 'ja', label: '日本語' },
  { value: 'en', label: '英語' },
  { value: 'auto', label: '自動判定' }
]

/** アプリ別の設定（補強 9）。macOS だけ出す */
export function AppProfilesPanel({ config, update }: ConfigPanelProps) {
  const [recent, setRecent] = useState<RecentApp[]>([])
  const [picked, setPicked] = useState('')
  const [manualId, setManualId] = useState('')
  const [manualName, setManualName] = useState('')
  const [error, setError] = useState('')
  const profiles = config.appProfiles

  useEffect(() => {
    void window.api.getRecentApps().then(setRecent)
  }, [])

  const candidates = recent.filter((app) => !profiles.some((p) => p.bundleId === app.bundleId))
  const full = profiles.length >= PROFILES_MAX

  const setProfiles = (next: AppProfile[]): void => update('appProfiles', next)
  const change = (index: number, patch: Partial<AppProfile>): void =>
    setProfiles(profiles.map((p, i) => (i === index ? { ...p, ...patch } : p)))
  const remove = (index: number): void => setProfiles(profiles.filter((_, i) => i !== index))

  const add = (bundleId: string, name: string): boolean => {
    const id = bundleId.trim()
    if (!isValidBundleId(id)) {
      setError('バンドル ID の形が正しくありません（例: com.tinyspeck.slackmacgap）')
      return false
    }
    if (profiles.some((p) => p.bundleId === id)) {
      setError('そのアプリはもう入っています')
      return false
    }
    setError('')
    setProfiles([...profiles, newProfile(id, name.trim().slice(0, PROFILE_NAME_MAX))])
    return true
  }

  const addPicked = (): void => {
    const app = candidates.find((a) => a.bundleId === picked) ?? candidates[0]
    if (app && add(app.bundleId, app.name)) setPicked('')
  }

  const addManual = (): void => {
    if (add(manualId, manualName || manualId)) {
      setManualId('')
      setManualName('')
    }
  }

  return (
    <>
      <SettingGroup
        title="アプリを追加"
        note="録音を始めたときに前面にあるアプリで、整える強さ・言語・AI 補正への指示を変えます。当てはまらないアプリは、ふだんの設定です。候補は、kotodama を起動してから録音したアプリです。"
      >
        <SettingRow as="div" label="最近録音したアプリから" disabled={full || candidates.length === 0}>
          <span className="select">
            <select
              value={picked || candidates[0]?.bundleId || ''}
              disabled={full || candidates.length === 0}
              onChange={(e) => setPicked(e.target.value)}
              aria-label="最近録音したアプリ"
            >
              {candidates.length === 0 && <option value="">（まだありません）</option>}
              {candidates.map((app) => (
                <option key={app.bundleId} value={app.bundleId}>
                  {app.name}
                </option>
              ))}
            </select>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M5 6.5 8 3.5l3 3M5 9.5l3 3 3-3" />
            </svg>
          </span>
          <button type="button" className="btn" disabled={full || candidates.length === 0} onClick={addPicked}>
            追加
          </button>
        </SettingRow>
        <SettingRow
          as="div"
          label="バンドル ID を入れて"
          description={`ターミナルで osascript -e 'id of app "Slack"' と打つと分かります。`}
          disabled={full}
          stacked
        >
          <input
            type="text"
            value={manualId}
            placeholder="例: com.tinyspeck.slackmacgap"
            aria-label="バンドル ID"
            disabled={full}
            onChange={(e) => setManualId(e.target.value.trim())}
          />
          <input
            type="text"
            value={manualName}
            placeholder="名前（例: Slack）"
            aria-label="名前"
            maxLength={PROFILE_NAME_MAX}
            disabled={full}
            onChange={(e) => setManualName(e.target.value)}
          />
          <button type="button" className="btn" disabled={full || !manualId} onClick={addManual}>
            追加
          </button>
        </SettingRow>
        {error && (
          <SettingRow as="div" label="">
            <small className="recording-hint" role="alert">
              {error}
            </small>
          </SettingRow>
        )}
      </SettingGroup>

      {profiles.map((profile, index) => (
        <SettingGroup key={profile.bundleId} title={profile.name || profile.bundleId} note={profile.bundleId}>
          <SettingRow label="名前">
            <input
              type="text"
              value={profile.name}
              maxLength={PROFILE_NAME_MAX}
              aria-label={`${profile.bundleId} の名前`}
              onChange={(e) => change(index, { name: e.target.value })}
            />
          </SettingRow>
          <SelectRow
            label="整える強さ"
            description={config.llmCorrection ? undefined : 'AI 補正が OFF なので、今は使われません（「AI補正」で ON にできます）。'}
            value={profile.level}
            options={LEVEL_OPTIONS}
            onChange={(v) => change(index, { level: v })}
          />
          <SelectRow
            label="言語"
            value={profile.language}
            options={LANGUAGE_OPTIONS}
            onChange={(v) => change(index, { language: v })}
          />
          <SettingRow
            label="AI 補正に足す指示（任意）"
            description="このアプリで録音したときだけ、AI 補正と音声編集に渡します。"
            stacked
          >
            <textarea
              value={profile.instructions}
              rows={2}
              maxLength={PROFILE_INSTRUCTIONS_MAX}
              placeholder={'例: 口語のまま。です・ます にしない\n例: 丁寧なメールの文体にする'}
              onChange={(e) => change(index, { instructions: e.target.value })}
            />
          </SettingRow>
          <SwitchRow
            label="止めて送信を許す"
            description="Shift を押しながら止める（または「止めて送信」のホットキーで止める）と、貼ったあとに Enter を送ります。送ると取り消せないので、チャットや Claude Code など、Enter で送るアプリだけ ON にしてください。"
            checked={profile.sendEnter}
            onChange={(v) => change(index, { sendEnter: v })}
          />
          <SettingRow as="div" label="">
            <button type="button" className="btn btn--plain" onClick={() => remove(index)}>
              このアプリを外す
            </button>
          </SettingRow>
        </SettingGroup>
      ))}
    </>
  )
}
