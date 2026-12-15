import { useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react'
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
import {
  LEARN_MIN_FIXES,
  addLearnedCandidate,
  isCoveredByDictionary,
  type LearnedCandidate,
  type LearningSummary
} from '@shared/learning'
import { STT_MODELS, sttSupportsKeywords } from '@shared/models'
import { Badge, SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

/** 手動以外の入口から入った語に付ける札 */
const SOURCE_LABELS: Record<DictionarySource, string | null> = {
  manual: null,
  learned: '学習',
  project: 'プロジェクト'
}

/**
 * 追加欄・編集中の語・まとめて追加の欄の書きかけ。設定画面（SettingsView）が持つ。
 * カテゴリを切り替えても消えないように、また「保存」のときに書きかけを知らせるため
 */
export interface DictionaryDraft {
  term: string
  misspellings: string
  /** 編集中の語の位置。null なら追加 */
  editingIndex: number | null
  bulkText: string
  /** 最後に「まとめて追加」したあと欄に残した行（通らなかった行）。欄がこれと同じなら書きかけではない */
  bulkLeftover: string
}

export const EMPTY_DICTIONARY_DRAFT: DictionaryDraft = {
  term: '',
  misspellings: '',
  editingIndex: null,
  bulkText: '',
  bulkLeftover: ''
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

/**
 * 「保存」で捨てられてしまう書きかけがあれば、知らせる文を返す。
 * 辞書は「追加」「更新」「まとめて追加」で一覧に入れてから「保存」で反映するので、欄に打っただけの語は保存されない
 */
export function pendingDraftMessage(
  draft: DictionaryDraft,
  entries: readonly DictionaryEntry[]
): string | null {
  if (draft.editingIndex !== null) {
    const entry = entries[draft.editingIndex]
    // 編集を開いただけで変えていなければ知らせない
    const changed =
      !entry ||
      draft.term.trim() !== entry.term ||
      !sameList(parseMisspellings(draft.misspellings), entry.misspellings)
    if (changed) return '辞書の語を編集中です。「更新」か「やめる」を押してから保存してください'
  } else if (draft.term.trim() || draft.misspellings.trim()) {
    return '辞書の追加欄に入力が残っています。「追加」を押すか、欄を空にしてから保存してください'
  }
  if (draft.bulkText.trim() && draft.bulkText.trim() !== draft.bulkLeftover.trim()) {
    return '辞書の「まとめて追加」の欄に、まだ追加していない行があります。「まとめて追加」を押すか、欄を空にしてから保存してください'
  }
  return null
}

interface DictionaryPanelProps extends ConfigPanelProps {
  draft: DictionaryDraft
  setDraft: Dispatch<SetStateAction<DictionaryDraft>>
  /** 覚えた言葉の候補（感動 E）。読み込み前は null */
  learning: LearningSummary | null
  /** 候補から外す。辞書と違い、すぐに記録へ反映する */
  onDismissLearned: (candidate: LearnedCandidate) => void
  onClearLearning: () => void
}

/** 候補の説明。直した回数と、そのままだった回数（文脈で書き分けている語の目安） */
function candidateDescription(candidate: LearnedCandidate): string {
  const fixed = `AI 補正が ${candidate.fixes} 回この直し方をしました`
  if (!candidate.kept) return `${fixed}。`
  return `${fixed}。${candidate.kept} 回はそのままにしています（文脈で書き分けている語かもしれません。辞書に入れると必ず置き換わります）。`
}

/** 日本語の変換を確定する Enter では追加しない */
function isSubmitKey(e: KeyboardEvent): boolean {
  return e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229
}

export function DictionaryPanel({
  config,
  update,
  draft,
  setDraft,
  learning,
  onDismissLearned,
  onClearLearning
}: DictionaryPanelProps) {
  const entries = config.dictionary
  const { term: termInput, misspellings: misspellingsInput, editingIndex, bulkText } = draft
  const [formError, setFormError] = useState<string | null>(null)
  const [bulkErrors, setBulkErrors] = useState<string[]>([])
  const [bulkResult, setBulkResult] = useState<string | null>(null)

  const setEntries = (next: DictionaryEntry[]): void => update('dictionary', next)
  const editing = editingIndex !== null
  const isFull = entries.length >= DICTIONARY_MAX_ENTRIES

  const resetForm = (): void => {
    setDraft((d) => ({ ...d, term: '', misspellings: '', editingIndex: null }))
    setFormError(null)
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
    setDraft((d) => ({
      ...d,
      editingIndex: index,
      term: entry.term,
      misspellings: entry.misspellings.join('、')
    }))
    setFormError(null)
  }

  const remove = (index: number): void => {
    setEntries(entries.filter((_, i) => i !== index))
    if (editingIndex === index) resetForm()
    else if (editingIndex !== null && index < editingIndex) {
      setDraft((d) => ({ ...d, editingIndex: editingIndex - 1 }))
    }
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
    const leftover = rejected.map((r) => r.text).join('\n')
    setDraft((d) => ({ ...d, bulkText: leftover, bulkLeftover: leftover }))
    setBulkErrors(rejected.map((r, i) => `${i + 1} 行目: ${r.error}`))
    setBulkResult(
      added.length
        ? `${added.length} 件を追加しました。「保存」を押すと反映されます。`
        : rejected.length
          ? null
          : '追加する語がありません'
    )
  }

  // 画面で辞書に入れた（まだ保存していない）候補も、ここで一覧から外す
  const candidates = (learning?.candidates ?? []).filter((c) => !isCoveredByDictionary(c, entries))

  const addCandidate = (candidate: LearnedCandidate): void => {
    const result = addLearnedCandidate(entries, candidate)
    if (result.ok) setEntries(result.entries)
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

      {candidates.length > 0 && (
        <SettingGroup
          title={`覚えた言葉の候補（${candidates.length}）`}
          note={`AI 補正が同じ直し方を ${LEARN_MIN_FIXES} 回以上した語です。辞書に入れると、次からは AI 補正を待たずに置き換わり、文字起こしのヒントにもなります。「辞書に入れる」は「保存」で反映されます。「外す」はすぐに反映され、その直し方はもう候補に出しません。`}
        >
          {candidates.map((candidate) => {
            const result = addLearnedCandidate(entries, candidate)
            const reason = editing
              ? '語の編集を終えてから入れてください。'
              : result.ok
                ? result.merged
                  ? `「${candidate.to}」の誤りやすい書き方に足します。`
                  : null
                : `入れられません: ${result.error}`
            return (
              <SettingRow
                key={`${candidate.from}→${candidate.to}`}
                as="div"
                label={
                  <>
                    <span className="dict-term">{candidate.to}</span>
                    <span className="dict-misspellings">← {candidate.from}</span>
                  </>
                }
                description={`${candidateDescription(candidate)}${reason ?? ''}`}
              >
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={editing || !result.ok}
                  onClick={() => addCandidate(candidate)}
                >
                  辞書に入れる
                </button>
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() => onDismissLearned(candidate)}
                >
                  外す
                </button>
              </SettingRow>
            )
          })}
        </SettingGroup>
      )}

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
            onChange={(e) => {
              const value = e.target.value
              setDraft((d) => ({ ...d, term: value }))
            }}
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
            onChange={(e) => {
              const value = e.target.value
              setDraft((d) => ({ ...d, misspellings: value }))
            }}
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
              onChange={(e) => {
                const value = e.target.value
                setDraft((d) => ({ ...d, bulkText: value }))
              }}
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

      <SettingGroup
        title="使うほど言葉を覚える"
        note={
          config.llmCorrection
            ? undefined
            : 'AI 補正が OFF のあいだは覚えません（「AI補正」の「文脈補正」）。'
        }
      >
        <SwitchRow
          label="AI 補正の直し方を覚えて、辞書の候補にする"
          description={`AI 補正の前と後の違いから、短い語の直し方（例: クベ → kube）と回数だけを記録します。文そのものは残しません。同じ直し方が ${LEARN_MIN_FIXES} 回たまると、この画面の上に候補として出ます。辞書には「辞書に入れる」を押したものだけが入ります。`}
          checked={config.termLearning}
          onChange={(v) => update('termLearning', v)}
        />
        <div className="setting-row setting-row--actions">
          <span className="setting-desc learn-tracked">
            記録している直し方: {learning?.tracked ?? 0} 件
          </span>
          <button
            type="button"
            className="btn"
            disabled={!learning?.tracked}
            onClick={onClearLearning}
          >
            記録を消す
          </button>
        </div>
      </SettingGroup>
    </>
  )
}
