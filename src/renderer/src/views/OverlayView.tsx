import { useEffect, useRef, useState } from 'react'
import {
  type CorrectionProgress,
  type OverlayNotice,
  type RecordingMode,
  type RecordingState,
  type SilentFormat
} from '@shared/ipc'

const STATE_LABELS: Record<RecordingState, string> = {
  idle: '',
  connecting: '接続中…',
  recording: '聞き取り中',
  finalizing: '確定処理中…',
  error: 'エラー'
}

/** 音声編集モード・直すモード・返事で差し替えるラベル（未定義の状態は STATE_LABELS を使う） */
const MODE_STATE_LABELS: Partial<Record<RecordingMode, Partial<Record<RecordingState, string>>>> = {
  edit: {
    recording: '編集内容を聞き取り中',
    finalizing: '編集を反映中…'
  },
  fix: {
    recording: '直す内容を聞き取り中',
    finalizing: '直しています…'
  },
  reply: {
    recording: '返事を聞き取り中',
    finalizing: '返事をまとめています…'
  }
}

/** 書き換える相手のチップの見出し */
const TARGET_CHIP_LABELS: Partial<Record<RecordingMode, string>> = {
  edit: '選択中',
  fix: '直す文'
}

/** 何も話さずに止めたらすることの案内 */
const SILENT_FORMAT_HINTS: Record<SilentFormat, string> = {
  default: '何も言わずに止めると、読みやすく整えます',
  custom: '何も言わずに止めると、設定の指示で整えます',
  translate: '何も言わずに止めると、日本語に訳します'
}

/** この文字数を超えたら、先頭が切れていることを薄く見せる（4 行に収まらないおおよその長さ） */
const LONG_TEXT_CHARS = 90
const METER_BARS = 5

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 入力の音量のメーター（補強 6）。マイクが音を拾っているかを見る */
function LevelMeter({ level }: { level: number }) {
  return (
    <span className="meter" aria-hidden="true">
      {Array.from({ length: METER_BARS }, (_, i) => (
        <span key={i} className={level > i / METER_BARS ? 'meter-bar meter-bar--on' : 'meter-bar'} />
      ))}
    </span>
  )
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
  /** 当てはめたアプリ別の設定・返事の相手・止めたら送信（補強 9・感動 B・補強 8） */
  const [profile, setProfile] = useState('')
  const [replyTo, setReplyTo] = useState('')
  const [send, setSend] = useState(false)
  /** 何も話さずに止めたらすること・それをしている最中 */
  const [silentFormat, setSilentFormat] = useState<SilentFormat | null>(null)
  const [formatting, setFormatting] = useState(false)
  /** 入力の音量・停止後の補正の進み具合（補強 6） */
  const [level, setLevel] = useState(0)
  const [progress, setProgress] = useState<CorrectionProgress | null>(null)
  /** 聞き取り中になった時刻。停止したら経過時間を止める */
  const startedAt = useRef<number | null>(null)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const prevState = useRef<RecordingState>('idle')

  useEffect(() => {
    const offState = window.api.onState((p) => {
      const prev = prevState.current
      prevState.current = p.state
      setState(p.state)
      setMode(p.mode ?? 'dictate')
      setSelectionPreview(p.selectionPreview ?? '')
      setProfile(p.profile ?? '')
      setReplyTo(p.replyTo ?? '')
      setSend(!!p.send)
      setSilentFormat(p.silentFormat ?? null)
      setFormatting(!!p.formatting)
      if (p.state === 'recording' || p.state === 'connecting') setPartial('')
      setErrorMessage(p.state === 'error' ? (p.message ?? '') : '')
      // 新しい録音の始まりと終わりで消す（聞き取り中に戻ったときは、接続中にコピーした数を残す）
      if (p.state === 'connecting' || p.state === 'idle') {
        setClipCount(0)
        setProjectName('')
        setFailures(0)
        startedAt.current = null
        setElapsedMs(0)
      }
      if (p.state === 'recording' && prev !== 'recording') {
        startedAt.current = Date.now()
        setElapsedMs(0)
      }
      if (p.state !== 'recording') setLevel(0)
      if (p.state !== 'finalizing') setProgress(null)
      // 録音を始めたら、前に出していた知らせは消す
      if (p.state === 'connecting' || p.state === 'recording') setNotice(null)
    })
    const offClips = window.api.onClips((count) => setClipCount(count))
    const offFailures = window.api.onSegmentFailures((count) => setFailures(count))
    const offNotice = window.api.onNotice((next) => setNotice(next))
    const offProject = window.api.onProject((name) => setProjectName(name))
    const offLevel = window.api.onLevel((value) => setLevel(value))
    const offProgress = window.api.onProgress((value) => setProgress(value))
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
      offLevel()
      offProgress()
    }
  }, [])

  // 聞き取り中の経過時間
  useEffect(() => {
    if (state !== 'recording') return
    const timer = setInterval(() => {
      if (startedAt.current !== null) setElapsedMs(Date.now() - startedAt.current)
    }, 250)
    return () => clearInterval(timer)
  }, [state])

  // 知らせの残り時間（Claude Code の返事を待つ間）
  useEffect(() => {
    if (!notice?.expiresAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [notice])

  const label =
    formatting && state === 'finalizing'
      ? silentFormat === 'translate'
        ? '日本語に訳しています…'
        : '整えています…'
      : MODE_STATE_LABELS[mode]?.[state] || STATE_LABELS[state]
  // 話し始めたら（文字が出たら）消す
  const showSilentFormat = silentFormat && state === 'recording' && !partial
  const targetLabel = TARGET_CHIP_LABELS[mode]
  const active = state === 'recording' || state === 'finalizing'
  const showSelection = targetLabel && selectionPreview && state !== 'idle' && state !== 'error'
  const showClips = clipCount > 0 && active
  const showProject = projectName && active
  const showFailures = failures > 0 && active
  const showProfile = profile && state !== 'idle' && state !== 'error'
  const showReply = replyTo && state !== 'idle' && state !== 'error'
  const showElapsed = active && startedAt.current !== null

  // 録音していないときの知らせ。録音の表示より後に来たものだけ出す（録音を始めたら消える）
  if (notice && (state === 'idle' || state === 'error')) {
    const remaining = notice.expiresAt ? Math.max(0, Math.ceil((notice.expiresAt - now) / 1000)) : null
    return (
      <div className="overlay">
        <div className={`pill pill--notice pill--notice-${notice.tone}`}>
          <span className="dot" />
          {notice.title && <span className="label">{notice.title}</span>}
          <span className="partial notice">{notice.text}</span>
        </div>
        {(notice.hint || remaining !== null) && (
          <div className="edit-chip">
            {notice.hint}
            {remaining !== null && <span className="chip-count">残り {remaining} 秒</span>}
          </div>
        )}
      </div>
    )
  }

  const progressLabel =
    state === 'finalizing' && progress && progress.total > 0 ? `補正中 ${progress.done}/${progress.total}` : null

  return (
    <div className="overlay">
      {showReply && <div className="edit-chip edit-chip--reply">{replyTo} に返事します（貼りません）</div>}
      {showSelection && (
        <div className="edit-chip">
          {targetLabel}: {selectionPreview}
        </div>
      )}
      {showSilentFormat && (
        <div className="edit-chip">{SILENT_FORMAT_HINTS[silentFormat]}</div>
      )}
      {showProfile && <div className="edit-chip">{profile} の設定で整えます</div>}
      {showClips && <div className="edit-chip">コピー {clipCount} 件を文に添えます</div>}
      {showProject && <div className="edit-chip">{projectName} のファイル名で書きます</div>}
      {send && state === 'finalizing' && <div className="edit-chip">貼ったあとに送信します</div>}
      {showFailures && (
        <div className="edit-chip edit-chip--warn">一部を聞き取れませんでした（音声は履歴に残します）</div>
      )}
      <div className={`pill pill--${state}`}>
        <span className="dot" />
        <span className="label">{progressLabel ?? label}</span>
        {state === 'recording' && <LevelMeter level={level} />}
        {showElapsed && <span className="elapsed">{formatElapsed(elapsedMs)}</span>}
        {state === 'error' && errorMessage ? (
          <span className="partial error">{errorMessage}</span>
        ) : (
          partial && (
            <span className={`partial${[...partial].length > LONG_TEXT_CHARS ? ' partial--long' : ''}`}>{partial}</span>
          )
        )}
      </div>
    </div>
  )
}
