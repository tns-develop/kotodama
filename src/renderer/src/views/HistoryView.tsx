import { useCallback, useEffect, useRef, useState } from 'react'
import type { HistoryEntry, HistoryListPayload, HistoryOutcome } from '@shared/history'
import { Badge } from './settings/controls'
import './settings/settings.css'
import './history.css'

/** 「コピーしました」などを消すまでの時間 */
const MESSAGE_MS = 2500

const OUTCOME_BADGES: Partial<Record<HistoryOutcome, { tone: 'ok' | 'warn' | 'bad'; label: string }>> = {
  copied: { tone: 'warn', label: '貼れず（クリップボードへ）' },
  partial: { tone: 'warn', label: '途中まで' },
  failed: { tone: 'bad', label: '失敗' },
  recovered: { tone: 'ok', label: '文字起こしし直し' },
  translated: { tone: 'ok', label: '日本語に訳した' }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** 今日なら「今日 12:03」、それより前なら「12/14 12:03」 */
function dateLabel(at: number, now = Date.now()): string {
  const d = new Date(at)
  const today = new Date(now)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return sameDay ? `今日 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** 結果の履歴（補強 4）。生の文と補正後を切り替え、コピー・削除・文字起こしし直しができる */
export function HistoryView() {
  const [payload, setPayload] = useState<HistoryListPayload | null>(null)
  const [showRaw, setShowRaw] = useState(false)
  const [message, setMessageState] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null)
  /** 文字起こしし直しに失敗した理由（項目ごと） */
  const [errors, setErrors] = useState<Record<string, string>>({})
  const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const setMessage = useCallback((text: string, tone: 'ok' | 'error'): void => {
    if (messageTimer.current) clearTimeout(messageTimer.current)
    setMessageState({ text, tone })
    messageTimer.current = setTimeout(() => {
      messageTimer.current = null
      setMessageState(null)
    }, MESSAGE_MS)
  }, [])

  useEffect(() => {
    document.title = 'Kotodama 履歴'
    void window.api.getHistory().then(setPayload)
    const off = window.api.onHistory(setPayload)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.repeat) window.close()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      off()
      window.removeEventListener('keydown', onKey)
      if (messageTimer.current) clearTimeout(messageTimer.current)
    }
  }, [])

  if (!payload) return <div className="history-view history-view--loading">読み込み中…</div>

  const copy = async (entry: HistoryEntry): Promise<void> => {
    const ok = await window.api.copyHistory(entry.id, showRaw ? 'raw' : 'text')
    setMessage(ok ? 'コピーしました' : 'コピーする文がありません', ok ? 'ok' : 'error')
  }

  const remove = async (entry: HistoryEntry): Promise<void> => {
    setPayload(await window.api.deleteHistory(entry.id))
  }

  const clearAll = async (): Promise<void> => {
    if (!window.confirm('履歴と、残した音声をすべて消します。')) return
    setPayload(await window.api.clearHistory())
  }

  const retranscribe = async (entry: HistoryEntry): Promise<void> => {
    setErrors(({ [entry.id]: _, ...rest }) => rest)
    const result = await window.api.retranscribeHistory(entry.id)
    if (result.ok) setMessage('文字起こしし直しました', 'ok')
    else setErrors((prev) => ({ ...prev, [entry.id]: result.error }))
  }

  const { entries, persisted, max, busyIds } = payload
  const isMac = window.api.platform === 'darwin'
  const lead = persisted
    ? `暗号化して${isMac ? 'この Mac' : 'この PC'}に残しています（新しい ${max} 件まで）。`
    : 'ディスクには残していません（kotodama を終了すると消えます）。'

  return (
    <div className="history-view">
      <header className="history-header">
        <h1>履歴</h1>
        <label className="history-toggle">
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={showRaw}
            onChange={(e) => setShowRaw(e.target.checked)}
          />
          文字起こしの生の文
        </label>
        <button type="button" className="btn btn--plain" disabled={!entries.length} onClick={() => void clearAll()}>
          すべて消す
        </button>
      </header>
      <p className="history-lead">
        {lead}
        失敗した録音の音声は 3 日（新しい 3 件まで）残し、文字起こしし直せます。トレイの「最近の結果」からも貼れます。
      </p>

      <main className="history-list">
        {!entries.length && <p className="history-empty">まだありません。話して貼った結果がここに残ります。</p>}
        {entries.map((entry) => {
          const badge = OUTCOME_BADGES[entry.outcome]
          const busy = busyIds.includes(entry.id)
          const body = showRaw ? entry.raw : entry.text
          return (
            <article key={entry.id} className="history-item">
              <div className="history-meta">
                <time dateTime={new Date(entry.at).toISOString()}>{dateLabel(entry.at)}</time>
                {entry.app && <span className="history-app">{entry.app}</span>}
                {entry.mode === 'edit' && <span className="history-mode">音声編集</span>}
                {entry.mode === 'fix' && <span className="history-mode">声で直した</span>}
                {entry.mode === 'reply' && <span className="history-mode">Claude Code に返事</span>}
                {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
              </div>
              {entry.note && <p className="history-note">{entry.note}</p>}
              <p className={`history-text${body.trim() ? '' : ' history-text--empty'}`}>
                {body.trim() || (showRaw ? '（生の文はありません）' : '（文は残っていません）')}
              </p>
              <div className="history-actions">
                {errors[entry.id] && <p className="form-error">文字起こしし直せませんでした: {errors[entry.id]}</p>}
                {entry.hasAudio && (
                  <button type="button" className="btn btn--small" disabled={busy} onClick={() => void retranscribe(entry)}>
                    {busy
                      ? '文字起こししています…'
                      : `音声から文字起こしし直す${entry.audioSec !== null ? `（${Math.max(1, Math.round(entry.audioSec))} 秒）` : ''}`}
                  </button>
                )}
                <button type="button" className="btn btn--small" disabled={!body.trim()} onClick={() => void copy(entry)}>
                  コピー
                </button>
                <button type="button" className="btn btn--small btn--plain" onClick={() => void remove(entry)}>
                  削除
                </button>
              </div>
            </article>
          )
        })}
      </main>

      <footer className="history-footer">
        <p className={`message message--${message?.tone ?? 'ok'}`} role="status">
          {message?.text}
        </p>
      </footer>
    </div>
  )
}
