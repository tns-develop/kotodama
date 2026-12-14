import type { TranscriptionDelay } from '@shared/ipc'
import { STT_MODELS } from '@shared/models'
import type { AudioInputDevice } from '../../lib/audio-devices'
import { SelectRow, SettingGroup, SettingRow } from './controls'
import type { ConfigPanelProps } from './types'

const MODEL_OPTIONS = STT_MODELS.map((m) => ({ value: m.id as string, label: m.label }))

const DELAY_OPTIONS: ReadonlyArray<{ value: TranscriptionDelay; label: string }> = [
  { value: 'minimal', label: 'minimal（最速）' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh（高精度）' }
]

interface SpeechPanelProps extends ConfigPanelProps {
  audioDevices: AudioInputDevice[]
}

export function SpeechPanel({ config, update, audioDevices }: SpeechPanelProps) {
  const micOptions = [
    { value: '', label: 'システム既定' },
    ...audioDevices.map((d) => ({ value: d.deviceId, label: d.label }))
  ]
  if (!micOptions.some((o) => o.value === config.microphoneDeviceId)) {
    micOptions.push({ value: config.microphoneDeviceId, label: '以前のデバイス（未接続）' })
  }

  return (
    <>
      <SettingGroup title="入力">
        <SelectRow
          label="使用するマイク"
          description="マイク権限許可後にデバイス名が表示されます。"
          value={config.microphoneDeviceId}
          options={micOptions}
          onChange={(v) => update('microphoneDeviceId', v)}
        />
      </SettingGroup>

      <SettingGroup title="文字起こし">
        <SelectRow
          label="音声入力モデル"
          value={config.model}
          options={MODEL_OPTIONS}
          onChange={(v) => update('model', v)}
        />
        <SettingRow label="言語ヒント" description="空欄にすると自動で判定します。">
          <input
            type="text"
            value={config.language}
            placeholder="ja"
            onChange={(e) => update('language', e.target.value.trim())}
          />
        </SettingRow>
        <SelectRow
          label="遅延 / 精度"
          description="minimal に近いほど速く、xhigh に近いほど高精度です。"
          value={config.delay}
          options={DELAY_OPTIONS}
          onChange={(v) => update('delay', v)}
        />
      </SettingGroup>
    </>
  )
}
