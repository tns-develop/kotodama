import { useState, type KeyboardEvent } from 'react'
import {
  DICTIONARY_MAX_ENTRIES,
  MISSPELLINGS_MAX,
  TERM_MAX_CHARS,
  entryError,
  parseBulk,
  parseMisspellings,
  type DictionaryEntry,
  type DictionarySource
} from '@shared/dictionary'
import { STT_MODELS, sttSupportsKeywords } from '@shared/models'
import { Badge, SettingGroup, SettingRow } from './controls'
import type { ConfigPanelProps } from './types'

/** 手動以外の入口から入った語に付ける札 */
const SOURCE_LABELS: Record<DictionarySource, string | null> = {
  manual: null,
  learned: '学習',
  project: 'プロジェクト'
}

/** 日本語の変換を確定する Enter では追加しない */
function isSubmitKey(e: KeyboardEvent): boolean {
  return e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229
}

export function DictionaryPanel({ config, update }: ConfigPanelProps) {
  const entries = config.dictionary
  const [termInput, setTermInput] = useState('')
  const [misspellingsInput, setMisspellingsInput] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  /** 編集中の語の位置。null なら追加 */
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [bulkText, setBulkText] = useState('')
  const [bulkErrors, setBulkErrors] = useState<string[]>([])
  const [bulkResult, setBulkResult] = useState<string | null>(null)

  const setEntries = (next: DictionaryEntry[]): void => update('dictionary', next)
  const editing = editingIndex !== null
  const isFull = entries.length >= DICTIONARY_MAX_ENTRIES

  const resetForm = (): void => {
    setTermInput('')
    setMisspellingsInput('')
    setFormError(null)
    setEditingIndex(null)
  }

  const submit = (): void => {
    if (!editing && isFull) {
      setFormError(`登録できるのは ${DICTIONARY_MAX_ENTRIES} 件までです`)
      return
    }
    const entry: DictionaryEntry = {
      term: termInput.trim(),
      misspellings: parseMisspellings(misspellingsInput),
      // 編集しても入口（手動・学習など）は変えない
      source: editingIndex !== null ? entries[editingIndex].source : 'manual'
    }
    const others = entries.filter((_, i) => i !== editingIndex)
    const error = entryError(entry, others)
    if (error) {
      setFormError(error)
      return
    }
    setEntries(
      editingIndex !== null
        ? entries.map((e, i) => (i === editingIndex ? entry : e))
        : [...entries, entry]
    )
    resetForm()
  }

  const startEdit = (index: number): void => {
    const entry = entries[index]
    setEditingIndex(index)
    setTermInput(entry.term)
    setMisspellingsInput(entry.misspellings.join('、'))
    setFormError(null)
  }

  const remove = (index: number): void => {
    setEntries(entries.filter((_, i) => i !== index))
    if (editingIndex === index) resetForm()
    else if (editingIndex !== null && index < editingIndex) setEditingIndex(editingIndex - 1)
  }

  const onFormKeyDown = (e: KeyboardEvent): void => {
    if (isSubmitKey(e)) {
      e.preventDefault()
      submit()
    } else if (e.key === 'Escape' && editing) {
      // 設定画面を閉じずに、編集だけやめる（SettingsView は defaultPrevented の ESC を無視する）
      e.preventDefault()
      resetForm()
    }
  }

  const addBulk = (): void => {
    const { added, rejected } = parseBulk(bulkText, entries)
    if (added.length) setEntries([...entries, ...added])
    // 通らなかった行だけを欄に残す。行番号は残した欄の中での位置
    setBulkText(rejected.map((r) => r.text).join('\n'))
    setBulkErrors(rejected.map((r, i) => `${i + 1} 行目: ${r.error}`))
    setBulkResult(
      added.length
        ? `${added.length} 件を追加しました。「保存」を押すと反映されます。`
        : rejected.length
          ? null
          : '追加する語がありません'
    )
  }

  const sttModelLabel = STT_MODELS.find((m) => m.id === config.model)?.label ?? config.model
  const keywordsNote = sttSupportsKeywords(config.model)
    ? null
    : `いまの音声入力モデル（${sttModelLabel}）には文字起こしのヒントを送りません。置き換えと AI 補正の用語集は効きます。`

  return (
    <>
      <p className="panel-lead">
        製品名・ライブラリ名・社内用語など、正しく書きたい語を登録します。登録した語は、文字起こしのヒント、誤りやすい書き方の置き換え、AI
        補正・音声編集の用語集の 3 か所で使います。変更は「保存」を押すと反映されます。
      </p>

      <SettingGroup title={editing ? '語を編集' : '語を追加'} note={keywordsNote ?? undefined}>
        <SettingRow
          label="書きたい表記"
          description="文字起こしのヒントと、AI 補正の用語集に使います。"
        >
          <input
            type="text"
            value={termInput}
            maxLength={TERM_MAX_CHARS}
            placeholder="kube"
            onChange={(e) => setTermInput(e.target.value)}
            onKeyDown={onFormKeyDown}
          />
        </SettingRow>
        <SettingRow
          label="誤りやすい書き方（任意）"
          description={`「、」で区切って ${MISSPELLINGS_MAX} 個まで。AI 補正が OFF でも、この書き方は書きたい表記に置き換えます。英字は大文字・小文字を区別しません。`}
        >
          <input
            type="text"
            value={misspellingsInput}
            placeholder="クベ、キューブ"
            onChange={(e) => setMisspellingsInput(e.target.value)}
            onKeyDown={onFormKeyDown}
          />
        </SettingRow>
        <div className="setting-row setting-row--actions">
          <p className="form-error" role="alert">
            {formError}
          </p>
          {editing && (
            <button type="button" className="btn" onClick={resetForm}>
              やめる
            </button>
          )}
          <button type="button" className="btn" onClick={submit}>
            {editing ? '更新' : '追加'}
          </button>
        </div>
      </SettingGroup>

      <SettingGroup
        title={`登録した語（${entries.length} / ${DICTIONARY_MAX_ENTRIES}）`}
        note="文字起こしのヒントは、語を増やしすぎると話していない語が出ることがあります。効果を見ながら足してください。"
      >
        {entries.length === 0 ? (
          <div className="setting-row">
            <span className="setting-desc">まだ登録した語はありません。</span>
          </div>
        ) : (
          entries.map((entry, index) => {
            const sourceLabel = SOURCE_LABELS[entry.source]
            return (
              <SettingRow
                key={entry.term}
                as="div"
                active={index === editingIndex}
                label={
                  <>
                    <span className="dict-term">{entry.term}</span>
                    {entry.misspellings.length > 0 && (
                      <span className="dict-misspellings">← {entry.misspellings.join('、')}</span>
                    )}
                  </>
                }
                badge={sourceLabel ? <Badge tone="ok">{sourceLabel}</Badge> : undefined}
              >
                <button type="button" className="btn btn--small" onClick={() => startEdit(index)}>
                  編集
                </button>
                <button type="button" className="btn btn--small" onClick={() => remove(index)}>
                  削除
                </button>
              </SettingRow>
            )
          })
        )}
      </SettingGroup>

      <section className="setting-group">
        <details className="setting-card dict-bulk">
          <summary>まとめて追加</summary>
          <div className="dict-bulk-body">
            <small className="setting-desc">
              1 行に 1 語ずつ「表記, 誤りやすい書き方, …」の形で書きます。区切りは「,」「、」かタブ（表計算ソフトからの貼り付け）です。
            </small>
            <textarea
              value={bulkText}
              rows={5}
              placeholder={'kube, クベ, キューブ\nSupabase\nKotodama, ことだま'}
              onChange={(e) => setBulkText(e.target.value)}
            />
            {bulkErrors.length > 0 && (
              <ul className="form-error" role="alert">
                {bulkErrors.map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            )}
            <div className="dict-bulk-actions">
              <p className="form-result" role="status">
                {bulkResult}
              </p>
              <button type="button" className="btn" onClick={addBulk}>
                まとめて追加
              </button>
            </div>
          </div>
        </details>
      </section>
    </>
  )
}
