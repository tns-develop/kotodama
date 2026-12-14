import { keySavedPlaceholder } from '../../lib/accelerator'
import { Badge, SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

interface GeneralPanelProps extends ConfigPanelProps {
  apiKeyInput: string
  onApiKeyInput: (value: string) => void
  keySaved: boolean
}

export function GeneralPanel({
  config,
  update,
  apiKeyInput,
  onApiKeyInput,
  keySaved
}: GeneralPanelProps) {
  return (
    <>
      <SettingGroup title="OpenAI">
        <SettingRow
          label="API キー"
          badge={keySaved ? <Badge tone="ok">保存済み</Badge> : <Badge tone="warn">未設定</Badge>}
          description="safeStorage で暗号化して保存されます。"
          stacked
        >
          <input
            type="password"
            value={apiKeyInput}
            placeholder={keySavedPlaceholder(keySaved)}
            onChange={(e) => onApiKeyInput(e.target.value)}
            autoComplete="off"
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title="効果音">
        <SwitchRow
          label="録音の開始・終了時に効果音を鳴らす"
          checked={config.soundEnabled}
          onChange={(v) => update('soundEnabled', v)}
        />
      </SettingGroup>
    </>
  )
}
