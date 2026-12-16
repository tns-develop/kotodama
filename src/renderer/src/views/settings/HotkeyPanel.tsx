import { useEffect, useState } from 'react'
import type { HoldKey } from '@shared/ipc'
import { eventToAccelerator } from '../../lib/accelerator'
import { SelectRow, SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

const HOLD_KEY_OPTIONS: ReadonlyArray<{ value: HoldKey; label: string }> = [
  { value: '', label: '使わない' },
  { value: 'rightOption', label: '右の Option' },
  { value: 'rightCommand', label: '右の Command' }
]

/**
 * ホットキーの入力欄と「キーを録音」。カテゴリを切り替えるとパネルごと外れるので、キー録音も一緒に止まる
 */
function HotkeyField({
  label,
  description,
  value,
  placeholder,
  onChange
}: {
  label: string
  description: string
  value: string
  placeholder: string
  onChange: (value: string) => void
}) {
  const [recordingKey, setRecordingKey] = useState(false)
  const [recordingHint, setRecordingHint] = useState('')

  // キー録音: capture フェーズでウィンドウ全体の keydown を捕捉
  useEffect(() => {
    if (!recordingKey) {
      setRecordingHint('')
      return
    }
    window.focus()
    const onKey = (e: KeyboardEvent): void => {
      // ESC もここで消費する。SettingsView は defaultPrevented を見て閉じない
      e.preventDefault()
      if (e.repeat) return
      if (e.key === 'Escape') {
        setRecordingKey(false)
        return
      }
      const accel = eventToAccelerator(e)
      if (accel) {
        onChange(accel)
        setRecordingKey(false)
        return
      }
      setRecordingHint('修飾キー＋通常キーを押してください（例: Ctrl+Shift+R）')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recordingKey, onChange])

  return (
    <SettingRow as="div" label={label} description={description} stacked>
      <input
        type="text"
        aria-label={label}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value.trim())}
      />
      <button
        type="button"
        className={`btn record-key${recordingKey ? ' record-key--active' : ''}`}
        onClick={() => setRecordingKey((v) => !v)}
      >
        {recordingKey ? 'キーを押す…' : 'キーを録音'}
      </button>
      {value && (
        <button type="button" className="btn btn--plain" onClick={() => onChange('')}>
          消す
        </button>
      )}
      {recordingHint && (
        <small className="recording-hint" role="status">
          {recordingHint}
        </small>
      )}
    </SettingRow>
  )
}

export function HotkeyPanel({ config, update }: ConfigPanelProps) {
  const isWin = window.api.platform === 'win32'
  const isMac = window.api.platform === 'darwin'

  return (
    <>
      <SettingGroup title="録音の開始・終了">
        <HotkeyField
          label="ホットキー"
          description={
            isWin
              ? '空欄の場合は Alt+Ctrl 1回のみ。「キーを録音」は globalShortcut 用（例: Ctrl+Shift+R）'
              : 'Electron アクセラレータ形式（例: CommandOrControl+Shift+R）。直接入力も可'
          }
          value={config.hotkey}
          placeholder="例: CommandOrControl+Shift+R"
          onChange={(v) => update('hotkey', v)}
        />
        <SwitchRow
          label={isWin ? 'Alt+Ctrl の同時押しで録音する' : 'Control ダブルタップで録音する'}
          description={
            isWin
              ? '同時に押して離すと開始します。録音中も1回で終了します。'
              : '録音中は Control 1 回で終了します。'
          }
          checked={config.doubleControl}
          onChange={(v) => update('doubleControl', v)}
        />
      </SettingGroup>

      {isMac && (
        <SettingGroup
          title="押している間だけ録音する"
          note="押してから 0.3 秒たつとピルが出て、離すと止まります。それより短く押した・押している間にほかのキーを押した（Option+文字など）ときは、何もしません。選択範囲の書き換えには使えません。"
        >
          <SelectRow
            label="長押しのキー"
            value={config.holdKey}
            options={HOLD_KEY_OPTIONS}
            onChange={(v) => update('holdKey', v)}
          />
        </SettingGroup>
      )}

      {/* 送ってよいアプリは「アプリ別」で決める。前面のアプリが分かるのは macOS だけ */}
      {isMac && (
        <SettingGroup
          title="止めて送信"
          note="送信（Enter）するのは、「アプリ別」で「止めて送信を許す」を ON にしたアプリだけです。ほかのアプリでは貼るだけにします。聞き取れなかった部分があるときも送りません。"
        >
          <HotkeyField
            label="ホットキー（任意）"
            description="録音中に押すと止めて、貼ったあとに Enter を送ります。待機中なら録音を始めます。Control 1 回で止めるとき・長押しのキーを離すときに Shift を押していても送ります。"
            value={config.sendHotkey}
            placeholder="例: CommandOrControl+Alt+Enter"
            onChange={(v) => update('sendHotkey', v)}
          />
        </SettingGroup>
      )}

      <SettingGroup title="最後の結果をもう一度貼る">
        <HotkeyField
          label="ホットキー（任意）"
          description="押すと、履歴の最新の結果を前面のアプリに貼ります。空欄なら使いません。押したキーを離すのを少し待ってから貼ります。"
          value={config.pasteLastHotkey}
          placeholder={isWin ? '例: Ctrl+Alt+V' : '例: CommandOrControl+Alt+V'}
          onChange={(v) => update('pasteLastHotkey', v)}
        />
      </SettingGroup>

      <SettingGroup title="直前の結果を声で直す（試作）">
        <HotkeyField
          label="ホットキー（任意）"
          description={
            isWin
              ? '押すと、直前に貼った文を直す録音を始めます。もう一度押すと止めます。空欄なら使いません。直した文はクリップボードに入れます。'
              : '押すと、直前に貼った文を直す録音を始めます。もう一度押すと止めます。空欄なら使いません。Control ダブルタップが ON なら、貼った直後の Control 1 回でも始められます（「AI補正」→「音声編集」）。'
          }
          value={config.fixHotkey}
          placeholder={isWin ? '例: Ctrl+Alt+E' : '例: CommandOrControl+Alt+E'}
          onChange={(v) => update('fixHotkey', v)}
        />
      </SettingGroup>
    </>
  )
}
