import { useEffect, useState } from 'react'
import { HISTORY_MAX_OPTIONS, type HistoryListPayload } from '@shared/history'
import { SelectRow, SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

interface HistorySummary {
  count: number
  audio: number
  persisted: boolean
}

function summarize(payload: HistoryListPayload): HistorySummary {
  return {
    count: payload.entries.length,
    audio: payload.entries.filter((e) => e.hasAudio).length,
    persisted: payload.persisted
  }
}

/** 設定の「一般」→「履歴」（補強 1・4）。ON/OFF と件数は「保存」で反映し、開く・消すはすぐ効く */
export function HistoryGroup({ config, update }: ConfigPanelProps) {
  const [summary, setSummary] = useState<HistorySummary | null>(null)

  useEffect(() => {
    void window.api.getHistory().then((p) => setSummary(summarize(p)))
    return window.api.onHistory((p) => setSummary(summarize(p)))
  }, [])

  const clear = async (): Promise<void> => {
    if (!window.confirm('履歴と、残した音声をすべて消します。')) return
    setSummary(summarize(await window.api.clearHistory()))
  }

  const where = window.api.platform === 'darwin' ? 'この Mac' : 'この PC'
  const status = summary
    ? `今 ${summary.count} 件（文字起こしし直せる音声 ${summary.audio} 件）。${summary.persisted ? '暗号化して残しています。' : 'ディスクには残していません。'}`
    : undefined

  return (
    <SettingGroup
      title="履歴"
      note="トレイの「最近の結果」から、前の結果をもう一度貼れます。失敗した録音は、残した音声から文字起こしし直せます（gpt-transcribe、1 分 $0.0045）。"
    >
      <SwitchRow
        label="結果の履歴を残す"
        description={`話して貼った結果と、失敗した録音の音声（3 日・新しい 3 件まで）を、API キーと同じ仕組みで暗号化して${where}に残します。OFF にして保存すると、残した分をディスクから消し、kotodama を終了するまでメモリにだけ持ちます。`}
        checked={config.historyEnabled}
        onChange={(v) => update('historyEnabled', v)}
      />
      <SelectRow
        label="残す件数"
        value={String(config.historyMax)}
        options={HISTORY_MAX_OPTIONS.map((n) => ({ value: String(n), label: `${n} 件` }))}
        onChange={(v) => update('historyMax', Number(v))}
      />
      <SettingRow as="div" label="履歴" description={status}>
        <button type="button" className="btn" onClick={() => window.api.openHistory()}>
          履歴を開く…
        </button>
        <button type="button" className="btn btn--plain" disabled={!summary?.count} onClick={() => void clear()}>
          すべて消す
        </button>
      </SettingRow>
    </SettingGroup>
  )
}
