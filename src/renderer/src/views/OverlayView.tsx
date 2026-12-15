import { useEffect, useState } from 'react'
import { type OverlayNotice, type RecordingMode, type RecordingState } from '@shared/ipc'

const STATE_LABELS: Record<RecordingState, string> = {
  idle: '',
  connecting: '接続中…',
  recording: '聞き取り中',
  finalizing: '確定処理中…',
  error: 'エラー'
}

/** 音声編集モード・直すモードで差し替えるラベル（未定義の状態は STATE_LABELS を使う） */
const MODE_STATE_LABELS: Partial<Record<RecordingMode, Partial<Record<RecordingState, string>>>> = {
  edit: {
    recording: '編集内容を聞き取り中',
    finalizing: '編集を反映中…'
  },
  fix: {
    recording: '直す内容を聞き取り中',
    finalizing: '直しています…'
  }
}

/** 書き換える相手のチップの見出し */
const TARGET_CHIP_LABELS: Partial<Record<RecordingMode, string>> = {
  edit: '選択中',
  fix: '直す文'
}

/** 録音状態の浮遊ピル。聞き取り中のテキストを逐次表示する。 */
export function OverlayView() {
  const [state, setState] = useState<RecordingState>('idle')
  const [mode, setMode] = useState<RecordingMode>('dictate')
  const [selectionPreview, setSelectionPreview] = useState('')
  const [partial, setPartial] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  /** 録音中にコピーして文に添えるテキストの数 */
  const [clipCount, setClipCount] = useState(0)
  /** AI 補正にファイル名を渡しているプロジェクト（感動 D） */
  const [projectName, setProjectName] = useState('')
  /** このセッションで聞き取れなかった区切りの数（補強 1） */
  const [failures, setFailures] = useState(0)
  /** 録音の外で出す知らせ（文字起こしし直しの結果など） */
  const [notice, setNotice] = useState<OverlayNotice | null>(null)

  useEffect(() => {
    const offState = window.api.onState((p) => {
      setState(p.state)
      setMode(p.mode ?? 'dictate')
      setSelectionPreview(p.selectionPreview ?? '')
      if (p.state === 'recording' || p.state === 'connecting') setPartial('')
      setErrorMessage(p.state === 'error' ? (p.message ?? '') : '')
      // 新しい録音の始まりと終わりで消す（聞き取り中に戻ったときは、接続中にコピーした数を残す）
      if (p.state === 'connecting' || p.state === 'idle') {
        setClipCount(0)
        setProjectName('')
        setFailures(0)
      }
      // 録音を始めたら、前に出していた知らせは消す
      if (p.state === 'connecting' || p.state === 'recording') setNotice(null)
    })
    const offClips = window.api.onClips((count) => setClipCount(count))
    const offFailures = window.api.onSegmentFailures((count) => setFailures(count))
    const offNotice = window.api.onNotice((next) => setNotice(next))
    const offProject = window.api.onProject((name) => setProjectName(name))
    // main が区間をつないだ全文を送ってくるので、受け取るたびに置き換える
    const offTranscript = window.api.onTranscript((text) => setPartial(text))
    window.api.rendererReady()
    return () => {
      offState()
      offTranscript()
      offClips()
      offProject()
      offFailures()
      offNotice()
    }
  }, [])

  const label = MODE_STATE_LABELS[mode]?.[state] || STATE_LABELS[state]
  const targetLabel = TARGET_CHIP_LABELS[mode]
  const showSelection = targetLabel && selectionPreview && state !== 'idle' && state !== 'error'
  const showClips = clipCount > 0 && (state === 'recording' || state === 'finalizing')
  const showProject = projectName && (state === 'recording' || state === 'finalizing')
  const showFailures = failures > 0 && (state === 'recording' || state === 'finalizing')

  // 録音していないときの知らせ。録音の表示より後に来たものだけ出す（録音を始めたら消える）
  if (notice && (state === 'idle' || state === 'error')) {
    return (
      <div className="overlay">
        <div className={`pill pill--notice pill--notice-${notice.tone}`}>
          <span className="dot" />
          <span className="partial notice">{notice.text}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="overlay">
      {showSelection && (
        <div className="edit-chip">
          {targetLabel}: {selectionPreview}
        </div>
      )}
      {showClips && <div className="edit-chip">コピー {clipCount} 件を文に添えます</div>}
      {showProject && <div className="edit-chip">{projectName} のファイル名で書きます</div>}
      {showFailures && (
        <div className="edit-chip edit-chip--warn">一部を聞き取れませんでした（音声は履歴に残します）</div>
      )}
      <div className={`pill pill--${state}`}>
        <span className="dot" />
        <span className="label">{label}</span>
        {state === 'error' && errorMessage ? (
          <span className="partial error">{errorMessage}</span>
        ) : (
          partial && <span className="partial">{partial}</span>
        )}
      </div>
    </div>
  )
}
