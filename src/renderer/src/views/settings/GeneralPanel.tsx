import { useEffect, useState } from 'react'
import type { LoginItemState } from '@shared/ipc'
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
  const [loginItem, setLoginItem] = useState<LoginItemState | null>(null)
  // 保存のたびに OS 側の状態が変わるので、設定が読み直されたら（launchAtLogin が変わったら）読み直す
  useEffect(() => {
    void window.api.getLoginItem().then(setLoginItem)
  }, [config.launchAtLogin])

  const loginDescription = !loginItem
    ? undefined
    : !loginItem.supported
      ? '配布ビルド（.app / インストーラー）だけで使えます。開発中（npm run dev）は登録しません。'
      : loginItem.needsApproval
        ? 'システム設定の「一般」→「ログイン項目」で、Kotodama を許可してください。'
        : 'OS のログイン項目に登録します。システム設定で外したら、ここも OFF になります。'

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

      <SettingGroup title="起動">
        <SwitchRow
          label="ログイン時に起動する"
          description={loginDescription}
          checked={config.launchAtLogin}
          disabled={!loginItem?.supported}
          onChange={(v) => update('launchAtLogin', v)}
        />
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

      <SettingGroup title="クリップボード">
        <SwitchRow
          label="貼り付けたあと、クリップボードを元に戻す"
          description="貼ってから 0.7 秒ほどで、貼る前の中身（文字・画像・HTML）に戻します。その間にほかの中身をコピーしていたら戻しません。結果をもう一度貼るときは、トレイの「最近の結果」か履歴を使ってください。Finder でコピーしたファイルは、名前の文字に戻ります。"
          checked={config.restoreClipboard}
          onChange={(v) => update('restoreClipboard', v)}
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
