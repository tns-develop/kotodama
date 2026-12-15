import { keySavedPlaceholder } from '../../lib/accelerator'
import { Badge, SettingGroup, SettingRow, SwitchRow } from './controls'
import { HistoryGroup } from './HistoryGroup'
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

      <HistoryGroup config={config} update={update} />

      <SettingGroup
        title="録音中のコピー（試作）"
        note="停止する前に、元の入力欄に戻ってください。貼り付けは停止したときに前面にあるアプリに入ります。"
      >
        <SwitchRow
          label="録音中にコピーしたテキストを、文に番号つきで添える"
          description="「このエラーなんだけど」と話しながらエラー文をコピーすると、話していた区切りの末尾に [1] が入り、コピーした中身を文の末尾に並べます。テキストだけに対応し、1 回の録音で 9 件、1 件 4,000 文字までです。パスワード管理アプリが「記録しない」印を付けたコピーは添えません。"
          checked={config.clipboardRefs}
          onChange={(v) => update('clipboardRefs', v)}
        />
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
