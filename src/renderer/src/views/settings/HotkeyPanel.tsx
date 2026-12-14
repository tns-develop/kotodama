import { useEffect, useState } from 'react'
import { eventToAccelerator } from '../../lib/accelerator'
import { SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

export function HotkeyPanel({ config, update }: ConfigPanelProps) {
  // カテゴリを切り替えるとこのパネルごと外れるので、キー録音も一緒に止まる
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
        update('hotkey', accel)
        setRecordingKey(false)
        return
      }
      setRecordingHint('修飾キー＋通常キーを押してください（例: Ctrl+Shift+R）')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recordingKey, update])

  const isWin = window.api.platform === 'win32'

  return (
    <SettingGroup title="録音の開始・終了">
      <SettingRow
        as="div"
        label="ホットキー"
        description={
          isWin
            ? '空欄の場合は Alt+Ctrl 1回のみ。「キーを録音」は globalShortcut 用（例: Ctrl+Shift+R）'
            : 'Electron アクセラレータ形式（例: CommandOrControl+Shift+R）。直接入力も可'
        }
        stacked
      >
        <input
          type="text"
          aria-label="ホットキー"
          value={config.hotkey}
          placeholder="例: CommandOrControl+Shift+R"
          onChange={(e) => update('hotkey', e.target.value.trim())}
        />
        <button
          type="button"
          className={`btn record-key${recordingKey ? ' record-key--active' : ''}`}
          onClick={() => setRecordingKey((v) => !v)}
        >
          {recordingKey ? 'キーを押す…' : 'キーを録音'}
        </button>
        {recordingHint && (
          <small className="recording-hint" role="status">
            {recordingHint}
          </small>
        )}
      </SettingRow>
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
  )
}
