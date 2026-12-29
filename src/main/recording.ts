/**
 * 録音セッションのライフサイクル管理。
 * 状態（recording / currentState / sttSession）をこのモジュールが所有する。
 *
 * 話した内容を失わない（補強 1）:
 * - 停止後に文字起こしが返らない（8 秒）・確定処理中に接続が切れたときは、確定した区間だけ貼って知らせる
 * - 録音中に接続が切れた・エラーになったときは、確定した区間の文と音声を履歴に残して知らせる
 * - 貼れなかったセッションも計測ログに outcome を付けて残す
 * 結果は履歴（history.ts）に残し、トレイから貼り直せる（補強 4）
 *
 * 貼ったあとも、声で直せる（感動 C の試作）: 貼った文を voice-fix.ts に覚えさせ、
 * 直すモード（startFixRecording）では選択の代わりにその文を音声指示で直し、取り消してから貼り直す
 *
 * 選択した文・直前に貼った文があるときに何も話さずに止めたら、設定の指示で整える（formatOnSilence）。
 * 選択した文が英語なら、整える代わりに日本語に訳し、貼らずにウィンドウに出す（translateEnglish）
 *
 * そのほか:
 * - アプリ別の設定（補強 9）: 前面のアプリで、整える強さ・言語・補正に足す指示をこのセッションだけ変える
 * - 止めて送信（補強 8）: Shift を押しながら止める・「止めて送信」のホットキーで止めると、貼ったあと Enter を送る。
 *   送るのは、アプリ別の設定で送信を許したアプリが、貼るときも前面にあるときだけ
 * - 長押し録音（補強 10）: キーを押した時点で裏で録音を始め、0.3 秒押し続けたらピルを出して確定する。
 *   それより前に離した・ほかのキーを押したら、何も残さずにやめる
 * - Claude Code への返事（感動 B）: 返事を待っている知らせがあるときに始めた録音は、貼らずにフックへ返す
 * - ピル（補強 6）: 音量のメーター（ピルにだけ送る）と、停止後の補正の進み具合
 */
import { clipboard, globalShortcut } from 'electron'
import { basename } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  AppConfig,
  CorrectionWait,
  IPC,
  LongRecordingAction,
  RecordingMode,
  RecordingState,
  RecordingStatePayload,
  SilentFormat
} from '@shared/ipc'
import type { HistoryOutcome } from '@shared/history'
import type { DictionaryEntry } from '@shared/dictionary'
import { sttKeywords } from '@shared/models'
import { loadApiKey, loadConfig } from './store'
import { createSttAdapter, SttSession } from './realtime'
import { copyText, pasteOrCopy } from './text-injector'
import { flushClipboardRestore, restoreClipboardSnapshot, type ClipboardSnapshot } from './clipboard-snapshot'
import { LevelMeter } from './audio-level'
import { applyProfile, noteFrontApp, resolveProfile } from './app-profiles'
import type { AppProfile } from '@shared/profiles'
import { pressEnter } from './keyboard'
import {
  claimReply,
  deliverReply,
  onOverlayFree,
  releaseReply,
  stopSpeaking,
  type ReplyClaim
} from './agent-bridge'
import { TranscriptPipeline } from './transcript-pipeline'
import { LatencyTrace, type SessionOutcome } from './latency'
import { preconnectChat } from './chat'
import { captureSelectionIfAny } from './selection'
import { ClipboardWatcher } from './clipboard-watch'
import { learnFromSession } from './term-learning'
import { resolveProject, type ProjectResolution } from './project-terms'
import { getFrontApp, type FrontApp } from './front-app'
import { focusLabel, focusProbeError, probeFocus, sameFocus, type FocusProbe } from './focus-probe'
import { addHistory } from './history'
import { AudioKeeper, maskSecrets } from './recovery'
import type { ProjectFilesPrompt } from './post-process'
import { normalizeSilentFormatPrompt } from '@shared/format'
import { applyFormat, applyVoiceEdit, hasNoInstruction } from './voice-edit'
import { isEnglishText, translateToJapanese } from './translate'
import { deliverFix, markFixStale, rememberResult, setEscapeOwned } from './voice-fix'
import { setCtrlKeyMode } from './global-keys'
import { ensureMicrophoneAccess, runMacPermissionOnboarding } from './permissions'
import {
  broadcast,
  clearOverlayNotice,
  closeLongRecordingDialog,
  hideOverlay,
  isOverlayNoticeShowing,
  openLongRecordingDialog,
  openSettingsWindow,
  sendToOverlay,
  sendToggle,
  showOverlay,
  showOverlayNotice,
  showTranslationWindow
} from './windows'
import { updateTray } from './tray'

let sttSession: SttSession | null = null
let recording = false
let currentState: RecordingState = 'idle'
let finalizeTimer: ReturnType<typeof setTimeout> | null = null
let appendedBytes = 0
/** 非 null なら音声編集モードか直すモード。書き換え対象の選択テキスト（直すモードでは直前に貼った文）を保持する */
let editOriginalText: string | null = null
/** このセッションの用途。teardown で dictate に戻す */
let sessionMode: RecordingMode = 'dictate'
/** startRecording の前処理中フラグ。選択検出の待ち時間中の多重起動を防ぐ */
let starting = false
/** このセッションの区間管理と計測。teardown で破棄する */
let pipeline: TranscriptPipeline | null = null
let trace: LatencyTrace | null = null
/** 停止後、renderer から audio:end が届いたら実行する後半処理 */
let pendingAudioEnd: (() => Promise<void>) | null = null
let audioEndTimer: ReturnType<typeof setTimeout> | null = null
/** 録音中のセッションの後半処理。stopRecording で pendingAudioEnd へ移す */
let sessionFinisher: (() => Promise<void>) | null = null
/** このセッションで最初の PCM が届いたときの処理（マイクが動き出した＝話してよい合図） */
let firstPcmHandler: (() => void) | null = null
/** 録音中のコピーを見張る（設定「録音中のコピーを文に添える」が ON のディクテーションだけ） */
let clipWatcher: ClipboardWatcher | null = null
/** このセッションの音声。失敗したときに履歴へ残し、あとで文字起こしし直せるようにする（補強 1） */
let sessionAudio: AudioKeeper | null = null
/** このセッションを履歴に残すときの情報 */
let sessionRecord: SessionRecord | null = null
/** ピルに出す音量（補強 6）。聞き取り中だけ送る */
let levelMeter: LevelMeter | null = null
/**
 * 長押しで始めて、まだ確定していない（0.3 秒たっていない）間は true。ピル・状態・トレイを出さずに裏で録音する（補強 10）
 */
let holdHidden = false
/** 長押しの確定を待つ間に、マイクが動き出した。確定したら「聞き取り中」にする */
let deferredEnter: (() => void) | null = null
/** 長押しで始めたセッションの印。キーを離した・取り消したときに、同じセッションかを確かめる */
let sessionHold: HoldPress | null = null

interface SessionRecord {
  /** 録音を始めた時刻（エポック ms） */
  at: number
  mode: RecordingMode
  /** 録音を始めたときに前面にあったアプリ */
  app: Promise<FrontApp | null>
  /** 録音を始めたときの前面の様子（計測ログ用。貼った直後と比べる） */
  focus: Promise<FocusProbe | null>
  /** 当てはめたアプリ別の設定（補強 9） */
  profile: AppProfile | null
  /** 返事の相手（reply のとき。感動 B） */
  reply: ReplyClaim | null
  /** 選択を調べる前のクリップボード（音声編集のとき。貼ったあとに戻す設定で使う） */
  clipboardBefore: ClipboardSnapshot | null
  /** 止めたら送信する（補強 8） */
  send: boolean
  /** 何も話さずに止めたらすること。何もしないなら null */
  silentFormat: SilentFormat | null
  /** 何も話さなかったので、文を整えている・訳している */
  formatting: boolean
  /** 長い録音の確認に応答がなく、自動で止めた。置き忘れなので、何も話していなくても整えない */
  autoStopped: boolean
}

/** 長押しの 1 回分（キーを押してから離すまで） */
interface HoldPress {
  cancelled: boolean
  confirmed: boolean
  /** 始められなかった理由（API キーがない・マイクの許可がない）。確定したときに出す（Option+文字のたびに出さない） */
  failure: string | null
}

/** 24kHz / 16bit / mono の 1 秒あたりのバイト数 */
const PCM_BYTES_PER_SEC = 48000
/** API が commit を受け付ける最短の音声（100ms） */
const MIN_COMMIT_BYTES = PCM_BYTES_PER_SEC / 10
/** audio:end が届かないときの保険。通常は数 ms で届く */
const AUDIO_END_FALLBACK_MS = 150
/** どちらの待ち方でも、停止からこれより早くは補正を打ち切らない */
const MIN_CORRECTION_DEADLINE_MS = 800
/**
 * 1 回の補正を待つ上限（補正の開始から）。間に合わない区間はルール辞書補正だけで貼る。
 * 実測は p50 1.2 秒・p90 2.5 秒・最大 3.2 秒（gpt-6-luna、2026-12 の latency.jsonl）
 */
const CORRECTION_BUDGET_MS: Record<CorrectionWait, number> = {
  quality: 3500,
  fast: 1000
}
/** 停止後に STT の確定が来ないときの保険。過ぎたら確定した区間だけで貼る */
const FINALIZE_TIMEOUT_MS = 8000
/** 前面のプロジェクトを調べる上限。超えたらファイル名なしで補正する（補正を待たせ続けない） */
const PROJECT_LOOKUP_TIMEOUT_MS = 3000

/** オーバーレイに出す選択テキストの表示上限 */
const SELECTION_PREVIEW_LENGTH = 24

// 意図しない長期録音による STT トークン消費を抑える
const LONG_RECORDING_THRESHOLD_MS = 120_000
const LONG_RECORDING_DIALOG_TIMEOUT_MS = 20_000

let longRecordingTimer: ReturnType<typeof setTimeout> | null = null
let longRecordingAutoStopTimer: ReturnType<typeof setTimeout> | null = null
let longRecordingPromptOpen = false

export function isRecording(): boolean {
  return recording
}

export function getCurrentState(): RecordingState {
  return currentState
}

/** 録音の開始から貼り付けまでの間か。この間はトレイ・ホットキーから履歴を貼らない（クリップボードを使うため） */
export function isSessionActive(): boolean {
  return (
    recording || starting || currentState === 'connecting' || currentState === 'recording' || currentState === 'finalizing'
  )
}

/** PCM を STT セッションへ転送する。 */
export function appendAudio(chunk: ArrayBuffer): void {
  if (!sttSession) return
  appendedBytes += chunk.byteLength
  sessionAudio?.push(chunk)
  sttSession.appendAudio(chunk)
  if (currentState === 'recording' && !holdHidden) levelMeter?.push(chunk)
  if (firstPcmHandler) {
    const handler = firstPcmHandler
    firstPcmHandler = null
    handler()
  }
}

/** 選択テキストを1行に畳んで先頭だけ返す（オーバーレイのチップ表示用）。 */
function buildSelectionPreview(): string | undefined {
  if (!editOriginalText) return undefined
  const flat = editOriginalText.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length > SELECTION_PREVIEW_LENGTH
    ? `${flat.slice(0, SELECTION_PREVIEW_LENGTH)}…`
    : flat
}

function buildStatePayload(state: RecordingState, message?: string): RecordingStatePayload {
  const record = sessionRecord
  return {
    state,
    message,
    mode: sessionMode,
    selectionPreview: buildSelectionPreview(),
    profile: record?.profile?.name,
    replyTo: record?.reply?.label,
    send: record?.send || undefined,
    silentFormat: record?.silentFormat ?? undefined,
    formatting: record?.formatting || undefined
  }
}

function setState(state: RecordingState, message?: string): void {
  currentState = state
  // 長押しの確定前は、ピル・効果音（worker）・トレイに出さない。確定したら今の状態を送る
  if (holdHidden) return
  broadcast(IPC.recordingState, buildStatePayload(state, message))
  updateTray(currentState, recording)
}

/** rendererReady 時に現在状態を再送する。 */
export function broadcastCurrentState(): void {
  broadcast(IPC.recordingState, buildStatePayload(currentState))
}

/** completed 待ちの保険タイマーを止める */
function clearFinalizeTimer(): void {
  if (finalizeTimer) {
    clearTimeout(finalizeTimer)
    finalizeTimer = null
  }
}

function stopClipWatcher(): void {
  clipWatcher?.stop()
  clipWatcher = null
}

/** 前面のエディタで開いているプロジェクトを調べる（感動 D）。失敗・時間切れは null */
function lookUpProject(
  folders: readonly string[],
  frontApp: Promise<FrontApp | null>
): Promise<ProjectResolution | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn('[kotodama] project lookup timed out')
      resolve(null)
    }, PROJECT_LOOKUP_TIMEOUT_MS)
  })
  const lookup = resolveProject(folders, frontApp).catch((err) => {
    console.warn('[kotodama] project lookup failed:', err instanceof Error ? err.message : err)
    return null
  })
  return Promise.race([lookup, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** 調べた結果をログに出す。ウィンドウ名そのものは出さない */
function logProject(resolution: ProjectResolution | null): void {
  if (!resolution) return
  const { app, how, titleError, project } = resolution
  const title = titleError ? `, window title unavailable: ${titleError}` : ''
  console.log(
    project
      ? `[kotodama] project: ${project.name} (${project.files.length} files) via ${how}, app=${app}${title}`
      : `[kotodama] project: none (${how}), app=${app ?? 'unknown'}${title}`
  )
}

/** 長時間録音まわりのタイマーとダイアログをリセット */
function clearLongRecordingTimers(): void {
  if (longRecordingTimer) {
    clearTimeout(longRecordingTimer)
    longRecordingTimer = null
  }
  if (longRecordingAutoStopTimer) {
    clearTimeout(longRecordingAutoStopTimer)
    longRecordingAutoStopTimer = null
  }
  longRecordingPromptOpen = false
  closeLongRecordingDialog()
}

/** 閾値経過後に確認ダイアログを出すタイマーを開始 */
function startLongRecordingWatch(): void {
  clearLongRecordingTimers()
  longRecordingTimer = setTimeout(() => {
    longRecordingTimer = null
    showLongRecordingPrompt()
  }, LONG_RECORDING_THRESHOLD_MS)
}

/** 確認ダイアログを表示。無応答なら 20 秒後に自動停止 */
function showLongRecordingPrompt(): void {
  if (!recording || longRecordingPromptOpen) return
  longRecordingPromptOpen = true
  const expiresAt = Date.now() + LONG_RECORDING_DIALOG_TIMEOUT_MS
  openLongRecordingDialog(expiresAt)
  longRecordingAutoStopTimer = setTimeout(() => {
    longRecordingAutoStopTimer = null
    if (sessionRecord) sessionRecord.autoStopped = true
    handleLongRecordingResponse('stop')
  }, LONG_RECORDING_DIALOG_TIMEOUT_MS)
}

/** ダイアログ応答を処理。「続ける」なら監視を再開、「停止」なら録音終了 */
export function handleLongRecordingResponse(action: LongRecordingAction): void {
  if (!longRecordingPromptOpen) return
  longRecordingPromptOpen = false
  if (longRecordingAutoStopTimer) {
    clearTimeout(longRecordingAutoStopTimer)
    longRecordingAutoStopTimer = null
  }
  closeLongRecordingDialog()
  if (action === 'stop') {
    void stopRecording()
    return
  }
  if (recording) startLongRecordingWatch()
}

/**
 * セッション後始末。全経路がここを通り recording 固着を防ぐ。
 * outcome は計測ログに残す結果（貼ったセッションは finishSession が書き済みなので、ここでは書かれない）
 */
function teardownSession(finalState: RecordingState, message: string | undefined, outcome: SessionOutcome): void {
  /** 長押しの確定前に終わった。ピルを出していないので、隠さない（ほかの知らせを出しているかもしれない） */
  const wasHidden = holdHidden
  if (trace && outcome !== 'ok') {
    // どの段階で終わったか（接続中・録音中・確定処理中）
    trace.setMeta({ stage: currentState })
    trace.report(outcome, finalState === 'error' ? message : undefined)
  }
  clearLongRecordingTimers()
  globalShortcut.unregister('Escape')
  setEscapeOwned(false)
  stopClipWatcher()
  clearFinalizeTimer()
  pendingAudioEnd = null
  sessionFinisher = null
  firstPcmHandler = null
  if (audioEndTimer) {
    clearTimeout(audioEndTimer)
    audioEndTimer = null
  }
  // 実行中の補正を中断し、停止処理の続き（finishSession）に貼り付けをさせない
  pipeline?.abort()
  pipeline = null
  trace = null
  sessionAudio = null
  // 返事を渡さずに終わった（Esc・聞き取れなかった）なら、Claude Code の知らせはまた返事を待つ（渡した後なら何もしない）
  const reply = sessionRecord?.reply ?? null
  if (reply) releaseReply(reply)
  // 音声編集を書き換えずに終えた（Esc・聞き取れなかった・エラー）なら、選択を調べる前のクリップボードに戻す（補強 5）。
  // クリップボードに選択の文が入ったままのときだけ（直した文を入れたときは残す）
  const before = sessionRecord?.clipboardBefore ?? null
  if (before && outcome !== 'ok' && outcome !== 'copied' && editOriginalText && clipboard.readText() === editOriginalText) {
    restoreClipboardSnapshot(before)
  }
  sessionRecord = null
  levelMeter = null
  // 長押しの確定前に終わったセッションは、ピルを出していないので状態も出さない（idle は送る。worker がマイクを止める）
  holdHidden = false
  deferredEnter = null
  sessionHold = null
  recording = false
  sttSession?.close()
  sttSession = null
  // マイクを確実に停止
  sendToggle(false)
  setState(finalState, message)
  // エラー時は 6 秒後にピルを隠す
  if (finalState === 'error') {
    console.error('[kotodama] session error:', message ?? '(詳細不明)')
    // 知らせ（文字起こしし直しの結果など）を出していたら、それが消すまで隠さない
    setTimeout(() => currentState === 'error' && !isOverlayNoticeShowing() && hideOverlay(), 6000)
  } else if (!wasHidden) {
    hideOverlay()
  }
  // 返事を待っている Claude Code の知らせがあれば、ピルに出し直す（エラーはその後）
  onOverlayFree(finalState === 'error' ? 6100 : 0)
  setCtrlKeyMode('idle')
  // 次のセッションへ持ち越さないようクリアする（上の setState より後なので、
  // このセッションの最終状態は編集モードのまま renderer へ届く）
  editOriginalText = null
  sessionMode = 'dictate'
}

/** 履歴に残す（補強 4）。文も音声もなければ何もしない。アプリの名前を待つので少し遅れて入る */
function saveHistory(
  record: SessionRecord,
  fields: { raw: string; text: string; outcome: HistoryOutcome; note: string | null },
  pcm: Buffer | null
): void {
  if (!fields.raw.trim() && !fields.text.trim() && !pcm) return
  void record.app.then((app) => {
    try {
      addHistory(
        {
          at: record.at,
          mode: record.mode,
          app: app ? app.name || app.bundleId : null,
          raw: fields.raw,
          text: fields.text,
          outcome: fields.outcome,
          note: fields.note ? maskSecrets(fields.note) : null
        },
        pcm
      )
    } catch (err) {
      console.warn('[kotodama] history: could not add:', err instanceof Error ? err.message : err)
    }
  })
}

/**
 * 録音中・接続中のエラー（接続が切れた・API のエラー・マイクの初期化に失敗）。
 * 確定した区間の文と音声を履歴に残してから後始末する（話した分を捨てない）。
 * 停止後（確定処理中）のエラーは、確定待ちをやめて finishSession に確定した分を貼らせる
 */
function failSession(message: string): void {
  const active = pipeline
  if (currentState === 'finalizing' && active && !active.isAborted) {
    if (active.settled) {
      // 文字起こしは確定済み。補正と貼り付けは接続を使わないので、そのまま続ける
      console.warn(`[kotodama] ignoring an error after transcription completed: ${message}`)
    } else if (active.giveUp('error', message)) {
      console.warn(`[kotodama] transcription incomplete (${message}), finishing with completed segments`)
    }
    return
  }
  const record = sessionRecord
  let rescued = ''
  if (active && record) {
    const raw = active.rawText()
    // 音声編集・直すモードの指示は、途中までだと書き換えに使えない。指示と音声だけ残す（貼れる文にはしない）。
    // Claude Code への返事は返さない（途中までの文は、自分の言葉なので貼れる文として残す）
    const text = record.mode === 'dictate' || record.mode === 'reply' ? active.currentText() : ''
    const pcm = sessionAudio?.take() ?? null
    if (text || raw || pcm) {
      saveHistory(record, { raw, text, outcome: text ? 'partial' : 'failed', note: message }, pcm)
      trace?.setMeta({ rescued: 'history' })
      rescued = text ? '。途中までの文を残しました（トレイの「最近の結果」）' : '。音声を残しました（トレイの「最近の結果」）'
      console.log(`[kotodama] rescued to history: ${text.length} chars, audio ${pcm ? `${(pcm.length / PCM_BYTES_PER_SEC).toFixed(1)}s` : 'none'}`)
    }
  }
  // 計測ログには元のエラー文だけを残す（ピルに出す文は救った内容を足したもの）
  trace?.setMeta({ stage: currentState })
  trace?.report('error', message)
  teardownSession('error', `${message}${rescued}`, 'error')
}

/**
 * 録音を始める。fixOriginal を渡すと直すモード（選択は調べず、その文を音声指示で直す。感動 C）。
 * hold を渡すと長押しの録音（補強 10）: 選択は調べず、確定する（revealHold）までピルを出さない
 */
async function startRecording(fixOriginal: string | null = null, hold: HoldPress | null = null): Promise<void> {
  // 選択検出の待ち時間中は recording が false のままなので、多重起動をここで弾く。
  // finalizing 中に始めると、前のセッションの後始末が新しいセッションを止めてしまう
  if (recording || starting || currentState === 'finalizing') return
  starting = true
  // 開始の各段階（選択検出・マイク起動・接続）にかかった時間を計測ログに残す
  const startupAt = performance.now()
  const sinceStart = (): number => Math.round(performance.now() - startupAt)
  // 前の貼り付けのあと、クリップボードを戻すのを待っていたら先に戻す（録音中のコピーの見張りが、戻した中身を拾わないように）
  flushClipboardRestore()

  const apiKey = loadApiKey()
  if (!apiKey) {
    starting = false
    console.error('[kotodama] session error: APIキーが未設定です')
    if (hold && !hold.confirmed) {
      hold.failure = 'APIキーが未設定です'
      return
    }
    setState('error', 'APIキーが未設定です')
    openSettingsWindow()
    return
  }

  const micGranted = await ensureMicrophoneAccess()
  if (!micGranted) {
    starting = false
    console.error('[kotodama] session error: マイク権限がありません')
    if (hold && !hold.confirmed) {
      hold.failure = 'マイク権限がありません'
      return
    }
    setState('error', 'マイク権限がありません')
    return
  }
  // 長押しを、許可の確認を待っている間に離した・取り消した
  if (hold?.cancelled) {
    starting = false
    return
  }
  // 未許可でも録音は続ける。案内は配布ビルドのウィザードに任せる
  void runMacPermissionOnboarding()

  const config = loadConfig()
  // 前面のアプリ。履歴に出す名前（補強 4）・プロジェクト選び（感動 D）・アプリ別の設定（補強 9）に使う。開始を待たせないよう並行して調べる
  const frontApp = getFrontApp().catch(() => null)
  void frontApp.then(noteFrontApp)
  // 前面のウィンドウとフォーカスのある部品（計測ログ用）。選択の検出（Cmd+C）より前の、録音を始めた時点の様子
  const focusAtStart = probeFocus(frontApp)
  // 返事を待っている Claude Code の知らせがあれば、この録音は返事にする（感動 B）。直すモードは直すほうを優先する
  const reply = fixOriginal ? null : claimReply()
  // 前面のエディタで開いているプロジェクトのファイル名を AI 補正に渡す（感動 D）。
  // 選択の検出（Cmd+C）より前に始め、前面のアプリとウィンドウが変わらないうちに読む
  const projectLookup =
    !fixOriginal && !reply && config.llmCorrection && config.projectFolders.length
      ? lookUpProject(config.projectFolders, frontApp)
      : null
  let clipboardBefore: ClipboardSnapshot | null = null
  if (fixOriginal) {
    editOriginalText = fixOriginal
    console.log(`[kotodama] voice fix mode: ${fixOriginal.length} chars to fix`)
  } else if (reply || hold) {
    // 返事は貼らないので、選択は使わない。長押しは、押しているキー（Option など）が Cmd+C に混ざらないよう調べない
    editOriginalText = null
    if (reply) console.log('[kotodama] reply mode: the result goes to the waiting Claude Code hook')
  } else {
    // 選択テキストがあれば音声編集モードに入る。await を含むため recording=true より前に
    // 済ませる（recording=true から adapter.connect までは同期で通す必要がある）
    const captured = config.voiceEditEnabled ? await captureSelectionIfAny() : null
    editOriginalText = captured?.text ?? null
    clipboardBefore = captured?.before ?? null
    if (editOriginalText) {
      console.log(`[kotodama] voice edit mode: ${editOriginalText.length} chars selected`)
    }
  }
  // アプリ別の設定（補強 9）。返事・直すモードには当てはめない（相手は前面のアプリではない）
  const profile =
    fixOriginal || reply || process.platform !== 'darwin' ? null : await resolveProfile(config.appProfiles, frontApp)
  if (profile) console.log(`[kotodama] app profile: ${profile.name}`)
  const sessionConfig = applyProfile(config, profile)
  sessionMode = fixOriginal ? 'fix' : reply ? 'reply' : editOriginalText ? 'edit' : 'dictate'
  if (hold?.cancelled) {
    // 前面のアプリを待つ間に、長押しを離した・取り消した
    starting = false
    editOriginalText = null
    sessionMode = 'dictate'
    if (reply) releaseReply(reply)
    return
  }

  starting = false
  recording = true
  setCtrlKeyMode('stop')
  appendedBytes = 0
  const record: SessionRecord = {
    at: Date.now(),
    mode: sessionMode,
    app: frontApp,
    focus: focusAtStart,
    profile,
    reply,
    clipboardBefore,
    send: false,
    silentFormat: editOriginalText ? silentFormatFor(editOriginalText, sessionMode, config) : null,
    formatting: false,
    autoStopped: false
  }
  const audio = new AudioKeeper()
  sessionRecord = record
  sessionAudio = audio
  sessionHold = hold
  // 長押しの確定前は、ピル・状態を出さない（revealHold で出す）
  holdHidden = !!hold && !hold.confirmed
  setState('connecting')
  if (!holdHidden) revealSession()

  // このセッションの用語辞書。文字起こしのヒント・置換・補正・音声編集に同じものを渡す。
  // 語の入口が増えたら（プロジェクトの語・学習した語）、ここで足す
  const dictionary: readonly DictionaryEntry[] = sessionConfig.dictionary
  const keywordCount = sttKeywords(sessionConfig.model, dictionary).length
  console.log(
    `[kotodama] connecting: model=${sessionConfig.model}, lang=${sessionConfig.language || 'auto'}, delay=${sessionConfig.delay}, keywords=${keywordCount}`
  )

  // teardown で editOriginalText がクリアされても書き換えを完了できるよう、
  // config/apiKey と同様にこのセッションの値をローカルへ固定する
  const editOriginal = editOriginalText
  // ディクテーションの補正は区間ごとに録音中から進める。音声編集は指示文全体が要るので停止後
  const correct = !editOriginal && sessionConfig.llmCorrection
  const usesLlm = correct || !!editOriginal

  const sessionTrace = new LatencyTrace()
  sessionTrace.setMeta({
    startSelectionMs: sinceStart(),
    mode: sessionMode,
    // 音声編集モードに入った理由の確認用（選択したつもりがないのに edit になっていないか）
    editChars: editOriginal ? editOriginal.length : undefined,
    stt: sessionConfig.model,
    delay: sessionConfig.delay,
    model: usesLlm ? sessionConfig.correctionModel : undefined,
    priority: usesLlm ? sessionConfig.llmPriority : undefined,
    wait: correct ? sessionConfig.correctionWait : undefined,
    level: correct ? sessionConfig.correctionLevel : undefined,
    // 辞書の語数が待ち時間や誤認識に効いていないかを見るため
    keywords: keywordCount,
    dictTerms: usesLlm ? dictionary.length : undefined,
    // アプリ別の設定を当てはめたか・長押しで始めたか（アプリの名前は残さない）
    profile: profile ? true : undefined,
    trigger: hold ? 'hold' : undefined
  })
  sessionTrace.waitFor(focusAtStart.then((probe) => sessionTrace.setMeta({ focusStart: focusLabel(probe) })))
  // 音声編集には渡さない（04 の案どおり、表記補正だけ）
  const sessionProject: Promise<ProjectFilesPrompt | null> | null =
    correct && projectLookup
      ? projectLookup.then((resolution) => {
          logProject(resolution)
          // どのアプリで使われ、どれだけ当たったか（ウィンドウ名で選べたか）を見るため
          sessionTrace.setMeta({
            app: resolution?.app ?? undefined,
            project: resolution?.how ?? 'timeout',
            projectFiles: resolution?.project?.files.length ?? 0
          })
          return resolution?.project ? { ...resolution.project, mention: sessionConfig.projectFileMentions } : null
        })
      : null
  const sessionPipeline = new TranscriptPipeline({
    config: sessionConfig,
    apiKey,
    correct,
    dictionary,
    project: sessionProject ?? undefined,
    trace: sessionTrace,
    onDisplayText: (text) => broadcast(IPC.transcriptText, text),
    // 停止後の「補正中 1/3」（補強 6）
    onProgress: (progress) => {
      if (pipeline === sessionPipeline) sendToOverlay(IPC.recordingProgress, progress)
    }
  })
  trace = sessionTrace
  pipeline = sessionPipeline
  levelMeter = new LevelMeter((level) => sendToOverlay(IPC.recordingLevel, level))

  const adapter = createSttAdapter(sessionConfig.model)
  const session = adapter.connect(apiKey, sessionConfig, dictionary, {
    onOpen: () => {
      // 録音状態への切り替えとマイク起動は接続を待たない（下の firstPcmHandler / sendToggle）。
      // ここでは貯めていた音声が送られ始めるだけ（keywords を送ったときは設定が通ってから。onReady）
      sessionTrace.setMeta({ startWsOpenMs: sinceStart() })
      // 最初の区間の補正が TLS 接続待ちにならないよう先に張っておく
      if (usesLlm) preconnectChat()
    },
    // keywords を送ったときは設定の応答を待ってから音声を送る。その待ちが増えていないかを startWsOpenMs と比べて見る
    onReady: () => sessionTrace.setMeta({ startReadyMs: sinceStart() }),
    // 録音は続く（keywords を外してやり直す）。上限を超えた・不正な語があるかを計測ログで見つけられるようにする
    onKeywordsRejected: () => sessionTrace.setMeta({ keywords: 0, keywordsRejected: true }),
    // コールバックはこのセッションの pipeline に固定する（閉じかけの接続から届く遅れイベントが
    // 次のセッションへ混ざらないように）
    onCommitSent: () => sessionPipeline.onCommitSent(),
    onCommitted: (itemId) => sessionPipeline.onCommitted(itemId),
    onDelta: (itemId, text) => sessionPipeline.onDelta(itemId, text),
    onCompleted: (itemId, text) => sessionPipeline.onCompleted(itemId, text),
    onCommitEmpty: () => sessionPipeline.onCommitEmpty(),
    // 聞き取れなかった区切りがあることをピルに出す（音声は履歴に残すので、文字起こしし直せる）
    onSegmentFailed: (itemId) => {
      sessionPipeline.onFailed(itemId)
      if (pipeline === sessionPipeline) broadcast(IPC.segmentFailures, sessionPipeline.failedCount)
    },
    // 終わったセッションの接続から届く遅れのイベントで、次のセッションを止めない
    onError: (message) => {
      if (pipeline === sessionPipeline) failSession(message)
    },
    onClose: () => {
      // 自分で閉じたとき（後始末の後）は pipeline が替わっている。録音中・確定処理中の予期しない切断だけ扱う
      if (pipeline === sessionPipeline && (recording || currentState === 'finalizing')) {
        failSession('接続が切断されました')
      }
    }
  })
  sttSession = session

  // 録音中にコピーしたテキストを、話していた区間に添える（感動 A の試作）。録音を始めた時点の中身は拾わない
  if (!editOriginal && sessionConfig.clipboardRefs) {
    clipWatcher = new ClipboardWatcher((text) => {
      const speaking = session.hasUncommittedSpeech
      const count = sessionPipeline.addClip(text, speaking)
      if (count === null) {
        console.log(`[kotodama] clip ignored: ${text.length} chars (empty or over the limit)`)
        return
      }
      console.log(`[kotodama] clip #${count}: ${text.length} chars, ${speaking ? 'while speaking' : 'in a pause'}`)
      broadcast(IPC.clipCount, count)
    })
  }

  // 音声が届き始めた（マイクが動き出した）ら「聞き取り中」にする（開始音もここで鳴る）
  const enterRecording = (): void => {
    if (!recording || pipeline !== sessionPipeline) return
    setState('recording')
    startLongRecordingWatch()
    // ファイル名を渡すプロジェクトをピルに出す（「接続中」に切り替わるときに消されないよう、聞き取り中になってから）
    void sessionProject?.then((project) => {
      if (project && pipeline === sessionPipeline && recording) broadcast(IPC.projectName, project.name)
    })
  }
  // マイクは接続と並行して起動する。
  // 接続が開くまで（keywords を送ったときは設定が通るまで）の音声は realtime.ts が貯めて、まとめて送る
  firstPcmHandler = () => {
    sessionTrace.setMeta({ startMicMs: sinceStart() })
    if (!recording) return
    // 長押しの確定前は、確定したときに「聞き取り中」にする（話し始めの音声は、もう送っている）
    if (holdHidden) deferredEnter = enterRecording
    else enterRecording()
  }
  sendToggle(true)

  // 停止後の後半（commit → 確定待ち → 補正 → 貼り付け）はこのセッションの値で実行する。
  // 思わぬ例外で「確定処理中」のまま止まらないよう、最後は必ず後始末する
  sessionFinisher = () =>
    finishSession(
      session,
      sessionPipeline,
      sessionTrace,
      editOriginal,
      sessionConfig,
      apiKey,
      usesLlm,
      dictionary,
      sessionProject,
      record,
      audio
    ).catch((err) => {
      console.error('[kotodama] finishing the session failed:', err)
      if (pipeline === sessionPipeline) {
        teardownSession('error', err instanceof Error ? err.message : '確定処理に失敗しました', 'error')
      }
    })
}

/** 何も話さずに止めたらすることを決める。訳すのは選択した文だけ（声で英語にして貼った文を、日本語に戻さないように） */
function silentFormatFor(original: string, mode: RecordingMode, config: AppConfig): SilentFormat | null {
  if (!config.formatOnSilence) return null
  if (mode === 'edit' && config.translateEnglish && isEnglishText(original)) return 'translate'
  return normalizeSilentFormatPrompt(config.silentFormatPrompt) ? 'custom' : 'default'
}

/**
 * ピルを出し、録音の操作を受け付ける。ふつうは始めてすぐ、長押しでは確定したとき（revealHold）に呼ぶ。
 * 確定前の長押しを取り消しても、前に貼った文・出していた知らせ・Escape に影響しないように、ここにまとめる
 */
function revealSession(): void {
  // Claude Code の知らせの読み上げがマイクに入らないよう止める（感動 B）
  stopSpeaking()
  // 前に貼った文は、この録音の後にはもう取り消しで置き換えない（感動 C）
  if (sessionMode !== 'fix') markFixStale('new-recording')
  // 前の録音のあとに出していた知らせ（文字起こしし直しの結果など）は、録音の表示に置き換える
  clearOverlayNotice(false)
  // Escape で中断できるようにする（best-effort）
  globalShortcut.register('Escape', () => cancelRecording())
  setEscapeOwned(true)
  showOverlay()
}

/** 長押しが確定した（0.3 秒押し続けた）。ピルを出し、マイクが動いていれば「聞き取り中」にする */
function revealHold(): void {
  if (!holdHidden || !recording) return
  holdHidden = false
  revealSession()
  // 隠している間の状態（接続中）を送る
  setState(currentState)
  const enter = deferredEnter
  deferredEnter = null
  enter?.()
}

/** 確定前の長押しをやめる。計測ログにも履歴にも残さない（Option+文字の入力のたびに残さないように） */
function cancelHiddenHold(): void {
  if (!recording) return
  console.log('[kotodama] hold: cancelled before it was confirmed')
  trace = null
  teardownSession('idle', undefined, 'cancel')
}

/** 止める。send なら、貼ったあとに Enter を送る（補強 8。送ってよいかは貼るときに確かめる） */
async function stopRecording(options: { send?: boolean } = {}): Promise<void> {
  if (!recording) return
  // 長押しの確定前に止めることはない（離したら取り消し）。念のため、確定していなければやめる
  if (holdHidden) {
    cancelHiddenHold()
    return
  }
  if (options.send && sessionRecord && sessionMode === 'dictate') sessionRecord.send = true
  clearLongRecordingTimers()
  // 停止の直前（見張りの間隔より短い間）にコピーしたものも拾ってから止める
  clipWatcher?.check()
  stopClipWatcher()
  // recording を先に false にして onClose の二重後始末を防ぐ
  recording = false
  trace?.markStop()
  // 止めた時点の前面の様子（計測ログ用）。フォーカスが話している間に動いたか、止めてから貼るまでに動いたかを分ける
  const stopTrace = trace
  stopTrace?.waitFor(probeFocus().then((probe) => stopTrace.setMeta({ focusStop: focusLabel(probe) })))
  setState('finalizing')
  // worker はマイクを止めた後に audio:end を返す。届いたら（または保険タイマーで）後半へ進む
  sendToggle(false)
  pendingAudioEnd = sessionFinisher
  sessionFinisher = null
  audioEndTimer = setTimeout(() => {
    console.warn('[kotodama] audio:end not received, committing anyway')
    onAudioEnd()
  }, AUDIO_END_FALLBACK_MS)

  // 文字起こしが返らないときの保険（確定がそろった時点で止める）。過ぎたら確定した区間だけで貼る（finishSession）
  finalizeTimer = setTimeout(() => {
    finalizeTimer = null
    if (pipeline?.giveUp('timeout', '最後の部分の文字起こしが返りませんでした')) {
      console.warn(
        `[kotodama] transcription did not complete in ${FINALIZE_TIMEOUT_MS}ms after stop, finishing with completed segments`
      )
    }
  }, FINALIZE_TIMEOUT_MS)
}

/** renderer がマイクを止め、最後の PCM を送り終えた合図。停止処理中なら後半へ進む。 */
export function onAudioEnd(): void {
  const run = pendingAudioEnd
  if (!run) return
  pendingAudioEnd = null
  if (audioEndTimer) {
    clearTimeout(audioEndTimer)
    audioEndTimer = null
  }
  void run()
}

/**
 * 補正を待つ締切（performance.now 基準の絶対時刻）。全区間の確定後に呼ぶ（全補正が始まっている）。
 * 最後に始まった補正に、待ち方ごとの上限（品質優先 3.5 秒 / 速さ優先 1 秒）まで時間を与える。
 * 補正がすべて終わっていれば finalize は締切を待たずに返る。
 */
function correctionDeadline(
  wait: CorrectionWait,
  sessionTrace: LatencyTrace,
  sessionPipeline: TranscriptPipeline
): number {
  const min = sessionTrace.deadlineAfterStop(MIN_CORRECTION_DEADLINE_MS)
  const lastStart = sessionPipeline.lastPendingCorrectionStartedAt()
  return lastStart === null ? min : Math.max(min, lastStart + CORRECTION_BUDGET_MS[wait])
}

const PASTE_KEY = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'
/** 貼ってから Enter を送るまで待つ時間（アプリが貼り付けを反映する前に送らないように。補強 8） */
const SEND_AFTER_PASTE_MS = 120
/** 送信しなかった理由などの知らせを出しておく時間 */
const AFTER_NOTICE_MS = 3500

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 止めて送信の結果（計測ログに残す） */
type SendResult = 'sent' | 'not-allowed' | 'app-changed' | 'incomplete' | 'not-pasted' | 'failed'

/**
 * 貼ったあとに Enter を送る（補強 8）。アプリ別の設定で送信を許したアプリが、今も前面にあるときだけ。
 * 誤って送ると取り消せないので、確かめられなければ送らない
 */
async function sendEnterIfAllowed(profile: AppProfile | null): Promise<SendResult> {
  if (!profile?.sendEnter) return 'not-allowed'
  const now = await getFrontApp().catch(() => null)
  if (!now || now.bundleId !== profile.bundleId) return 'app-changed'
  // 送ったあとは、取り消し（Cmd+Z）で貼った文を置き換えられない（感動 C）
  markFixStale('sent')
  await sleep(SEND_AFTER_PASTE_MS)
  try {
    await pressEnter()
  } catch (err) {
    console.error('[kotodama] send: could not press Enter:', err instanceof Error ? err.message : err)
    return 'failed'
  }
  return 'sent'
}

/**
 * 貼った直後の前面の様子を計測ログに残し、録音を始めたときと比べる（focusMoved）。
 * 貼ったのに何も入らないとき、フォーカスがどこへ動いていたかを見るため。貼り付けと後始末は待たせない
 */
function noteFocusAfterPaste(sessionTrace: LatencyTrace, record: SessionRecord): void {
  const atPaste = probeFocus()
  sessionTrace.waitFor(
    Promise.all([record.focus, atPaste]).then(([start, paste]) => {
      const same = sameFocus(start, paste)
      // 調べられなかったときは、Windows の PowerShell が止まった理由も残す（配布ビルドではログを見られないため）
      const failed = [start, paste].some((probe) => probe !== null && !probe.ok)
      sessionTrace.setMeta({
        focusPaste: focusLabel(paste),
        focusMoved: same === undefined ? undefined : !same,
        focusError: failed ? focusProbeError() : undefined
      })
    })
  )
}

/** 送らなかったときに、止めた後のピルに出す文 */
function sendSkippedNotice(result: SendResult, profile: AppProfile | null): string | null {
  if (result === 'not-allowed') {
    return profile
      ? `${profile.name} では送信を許していないので、貼るだけにしました（設定の「アプリ別」）`
      : 'このアプリでは送信を許していないので、貼るだけにしました（設定の「アプリ別」で許せます）'
  }
  if (result === 'app-changed') return '前面のアプリが変わったので、送信しませんでした'
  if (result === 'failed') return 'Enter を送れませんでした（貼るところまでは済んでいます）'
  return null
}
/** 貼れなかったとき（アクセシビリティの許可がない）にピルへ出す文 */
const COPIED_MESSAGE = `アクセシビリティの許可がないので貼れませんでした。${PASTE_KEY} で貼ってください`

/**
 * 停止後の後半。必要なときだけ commit し、全区間の確定を待って貼り付ける。
 * teardown（キャンセル・エラー）されたら pipeline.isAborted で気づいて何もしない。
 * 文字起こしが最後まで返らなかった（giveUp）・一部を聞き取れなかったときは、確定した区間だけ貼って音声を履歴に残す
 */
async function finishSession(
  session: SttSession,
  sessionPipeline: TranscriptPipeline,
  sessionTrace: LatencyTrace,
  editOriginal: string | null,
  config: AppConfig,
  apiKey: string,
  usesLlm: boolean,
  dictionary: readonly DictionaryEntry[],
  sessionProject: Promise<ProjectFilesPrompt | null> | null,
  record: SessionRecord,
  audio: AudioKeeper
): Promise<void> {
  sessionTrace.mark('audioEnd')
  sessionTrace.setMeta({ audio: `${(appendedBytes / PCM_BYTES_PER_SEC).toFixed(1)}s` })
  if (usesLlm) preconnectChat()

  // 区切りの無音中に停止した場合、その区間は commit 済みなので commit しない（STT 待ちがなくなる）
  const hasAudio = appendedBytes >= MIN_COMMIT_BYTES
  // 何も話さずに止めたら文を整えるとき、無音は文字起こしに送らない。待ちがなくなり、
  // 無音から作られた架空の文を指示として選択範囲を書き換えてしまうこともない
  const silent = record.silentFormat !== null && !session.hasUncommittedSpeech && session.vadStats().autoCommits === 0
  // 区間がまだ無いときは、発話を検出できていなくても従来どおり全体を commit する（小声の取りこぼし防止）
  const needCommit =
    session.hasUncommittedSpeech || (sessionPipeline.segmentCount === 0 && hasAudio && !silent)
  if (needCommit) {
    const ms = Math.round((appendedBytes / PCM_BYTES_PER_SEC) * 1000)
    console.log(`[kotodama] committing: sent ${appendedBytes} bytes (~${ms}ms of audio)`)
    session.commit()
    sessionTrace.mark('commit')
  } else {
    sessionTrace.mark('commitSkipped')
  }

  await sessionPipeline.whenAllCompleted()
  if (sessionPipeline.isAborted) return
  // 確定がそろえば保険タイマーは不要
  clearFinalizeTimer()
  sessionTrace.mark('sttDone')
  /** 文字起こしが最後まで返らなかった理由（時間切れ・接続が切れた）。最後まで返ったなら null */
  const gaveUp = sessionPipeline.gaveUp
  const failedSegments = sessionPipeline.failedCount
  const incomplete = gaveUp !== null || failedSegments > 0
  // 区間が分かれない・切れすぎるときに閾値を調整するための材料
  const vad = session.vadStats()
  sessionTrace.setMeta({
    segments: sessionPipeline.segmentCount,
    failedSegments: failedSegments || undefined,
    vadAutoCommits: vad.autoCommits,
    vadNoiseDb: vad.noiseDb,
    vadMedianDb: vad.medianDb,
    vadSpeechDb: vad.speechDb,
    vadMaxPauseMs: vad.maxPauseMs,
    vadSpeechPct: vad.speechRatio,
    vadThresholdDb: vad.thresholdDb
  })
  /** 足りない理由（履歴とピルに出す） */
  const missing = gaveUp ? gaveUp.message : '一部の区切りを聞き取れませんでした'
  /** 計測ログの結果。貼れたかどうかは後で決める */
  const incompleteOutcome: SessionOutcome = gaveUp ? gaveUp.outcome : 'partial'

  let text: string
  let raw: string
  /** 履歴に添える文（何も話さずに整えたとき） */
  let formatNote: string | null = null
  if (editOriginal) {
    const fixing = record.mode === 'fix'
    raw = sessionPipeline.rawText()
    if (incomplete) {
      // 指示の一部が欠けたまま書き換えると、選択範囲（直すモードでは貼った文）を意図しない形に変えてしまう。
      // 書き換えず、指示と音声を残す
      const pcm = audio.take()
      saveHistory(record, { raw, text: '', outcome: 'failed', note: missing }, pcm)
      sessionTrace.report(incompleteOutcome, missing)
      const kept = `${pcm ? '音声' : '指示'}を履歴に残しました`
      teardownSession('error', `${missing}。${fixing ? '直さず' : '編集せず'}、${kept}`, incompleteOutcome)
      return
    }
    if (record.silentFormat && hasNoInstruction(raw)) {
      if (record.silentFormat === 'translate') {
        await finishTranslation(editOriginal, config, apiKey, dictionary, record, sessionTrace, sessionPipeline)
        return
      }
      const formatted = await formatSilently(editOriginal, config, apiKey, dictionary, record, sessionTrace, sessionPipeline)
      if (formatted === null) return
      // 履歴の「生の文」に整える前の文を残す（取り消しが効かないアプリでも取り出せるように）
      if (fixing) {
        await finishFix(formatted, editOriginal, record, sessionTrace, sessionPipeline, FORMAT_NOTE)
        return
      }
      text = formatted
      raw = editOriginal
      formatNote = FORMAT_NOTE
    } else {
      if (!raw) {
        teardownSession('idle', undefined, 'empty')
        return
      }
      const endEdit = sessionTrace.startCorrection()
      const result = await applyVoiceEdit(editOriginal, raw, apiKey, config, dictionary, fixing ? 'last' : 'selection')
      const edited = result?.content ?? null
      endEdit(edited ? 'ok' : 'failed', result?.serviceTier)
      sessionTrace.mark('llmDone')
      if (sessionPipeline.isAborted) return
      // 失敗時は貼り付けない（選択範囲・貼った文を壊さない）。話した指示は履歴に残す
      if (!edited) {
        const failure = fixing ? '直せませんでした' : 'テキストの編集に失敗しました'
        saveHistory(record, { raw, text: '', outcome: 'failed', note: failure }, null)
        sessionTrace.report('error', failure)
        teardownSession('error', `${failure}（指示は履歴に残しました）`, 'error')
        return
      }
      if (fixing) {
        await finishFix(edited, raw, record, sessionTrace, sessionPipeline)
        return
      }
      text = edited
    }
  } else {
    text = await sessionPipeline.finalize(
      correctionDeadline(config.correctionWait, sessionTrace, sessionPipeline)
    )
    if (sessionPipeline.isAborted) return
    raw = sessionPipeline.rawText()
    // 試作の使われ方を見るため（コピーを添えた数）
    if (config.clipboardRefs) sessionTrace.setMeta({ clips: sessionPipeline.clipCount })
    if (!text) {
      if (incomplete) {
        // 1 つも返らなかった。音声を残して、あとで文字起こしし直せるようにする
        const reason =
          gaveUp?.outcome === 'error' ? gaveUp.message : gaveUp ? '文字起こしが返りませんでした' : '聞き取れませんでした'
        const pcm = audio.take()
        saveHistory(record, { raw, text: '', outcome: 'failed', note: reason }, pcm)
        if (pcm) sessionTrace.setMeta({ rescued: 'history' })
        sessionTrace.report(incompleteOutcome, reason)
        teardownSession('error', pcm ? `${reason}。音声を履歴に残しました` : reason, incompleteOutcome)
        return
      }
      teardownSession('idle', undefined, 'empty')
      return
    }
    // Claude Code への返事（感動 B）。貼らずにフックへ返す
    if (record.mode === 'reply') {
      finishReply(text, raw, record, sessionTrace, incomplete ? { missing, outcome: incompleteOutcome, pcm: audio.take() } : null)
      return
    }
  }

  let delivered: 'pasted' | 'copied'
  try {
    // 音声編集では、戻す設定のとき、選択を調べる前の中身に戻す（補強 5）
    delivered = await pasteOrCopy(text, editOriginal ? record.clipboardBefore : undefined)
  } catch (err) {
    // キー送出に失敗した。文はクリップボードに入っている（貼り付けはクリップボードを経由する）
    const message = err instanceof Error ? err.message : '貼り付けに失敗しました'
    rememberResult(text, 'not-pasted')
    saveHistory(record, { raw, text, outcome: 'copied', note: joinNotes(formatNote, message) }, incomplete ? audio.take() : null)
    sessionTrace.report('error', message)
    teardownSession('error', `${message}（文はクリップボードに入っています）`, 'error')
    return
  }
  sessionTrace.mark('paste')
  noteFocusAfterPaste(sessionTrace, record)
  sessionTrace.setMeta({ chars: text.length })
  // 貼った文を、声で直す相手にする（感動 C）。選択範囲の書き換え・貼れなかった文は、直せるが取り消しでは置き換えない
  rememberResult(text, delivered === 'copied' ? 'not-pasted' : editOriginal ? 'selection-edit' : null)
  // 止めて送信（補強 8）。足りない分があるときは送らない（確定した分だけの文を送ってしまわないように）
  let sendResult: SendResult | null = null
  if (record.send) {
    sendResult =
      delivered !== 'pasted' ? 'not-pasted' : incomplete ? 'incomplete' : await sendEnterIfAllowed(record.profile)
    sessionTrace.setMeta({ send: sendResult })
    if (sendResult === 'sent') console.log('[kotodama] send: pressed Enter after the paste')
  }

  // 足りない分があれば、音声を残して文字起こしし直せるようにする
  const pcm = incomplete ? audio.take() : null
  const outcome: HistoryOutcome = incomplete ? 'partial' : delivered
  const problem = delivered === 'copied' ? 'アクセシビリティの許可がないので貼れませんでした' : incomplete ? missing : null
  const note = joinNotes(formatNote, problem)
  saveHistory(record, { raw, text, outcome, note }, pcm)
  if (incomplete) {
    sessionTrace.setMeta({ rescued: 'pasted' })
    console.warn(`[kotodama] pasted ${text.length} chars from completed segments (${missing})`)
  }

  // 使うほど言葉を覚える（感動 E）。LLM 補正の直し方を記録する。貼り付けの後なので待ち時間には入らない
  if (!editOriginal && config.llmCorrection && config.termLearning) {
    // プロジェクトのファイルへの直し（レコーディングのティーエス → @src/main/recording.ts）は辞書の語にしない
    const project = sessionProject ? await sessionProject : null
    const paths = project ? new Set(project.files.flatMap((f) => [f, basename(f)])) : null
    const found = learnFromSession(
      sessionPipeline.correctionSamples(),
      dictionary,
      paths ? (fix) => paths.has(fix.to.replace(/^@/, '')) : undefined
    )
    sessionTrace.setMeta({ learnedFixes: found })
  }

  // 貼っている間に中断された（Esc）。貼った分は履歴に残した。後始末は済んでいて、次の録音が始まっているかもしれない
  if (sessionPipeline.isAborted) return
  if (delivered === 'copied') {
    sessionTrace.report('copied')
    teardownSession('error', COPIED_MESSAGE, 'copied')
    return
  }
  if (incomplete) {
    sessionTrace.report(incompleteOutcome, gaveUp?.message)
    // 送らなかったことを先に書く（ピルは 2 行で切れるので、大事なほうを前に）
    const notes = [sendResult === 'incomplete' ? '送信はしていません' : null, pcm ? '音声は履歴に残しました' : null].filter(Boolean)
    const kept = notes.length ? `（${notes.join('。')}）` : ''
    const what = gaveUp ? '確定した分' : '聞き取れた分'
    teardownSession('error', `${missing}。${what}を貼りました${kept}`, incompleteOutcome)
    return
  }
  sessionTrace.report('ok')
  teardownSession('idle', undefined, 'ok')
  const skipped = sendResult ? sendSkippedNotice(sendResult, record.profile) : null
  if (skipped) showOverlayNotice({ text: skipped, tone: 'info' }, AFTER_NOTICE_MS)
}

/** 何も話さずに整えた結果に添える、履歴の文 */
const FORMAT_NOTE = '指示がなかったので、設定の指示で整えました（「文字起こしの生の文」に元の文があります）'
/** 音声が 1 つも届かないまま録音がこれより長く続いたら、マイクの不調とみなす（起動は約 0.5 秒） */
const NO_AUDIO_LIMIT_MS = 2000

function joinNotes(...notes: Array<string | null>): string | null {
  return notes.filter(Boolean).join('。') || null
}

/** 置き忘れ・マイクの不調なら、後始末をして true を返す（話したつもりの指示と違うことをしない） */
function endIfNotIntended(record: SessionRecord, sessionTrace: LatencyTrace): boolean {
  const noAudio = appendedBytes === 0 && Date.now() - record.at > NO_AUDIO_LIMIT_MS
  if (!record.autoStopped && !noAudio) return false
  sessionTrace.setMeta({ format: noAudio ? 'skipped-no-audio' : 'skipped-auto-stop' })
  teardownSession('idle', undefined, 'empty')
  return true
}

/**
 * 何も話さずに止めたときの整形。整えた文を返す。貼るものがないとき（変わらない・失敗・中断・整えない場合）は
 * 後始末まで済ませて null を返す
 */
async function formatSilently(
  original: string,
  config: AppConfig,
  apiKey: string,
  dictionary: readonly DictionaryEntry[],
  record: SessionRecord,
  sessionTrace: LatencyTrace,
  sessionPipeline: TranscriptPipeline
): Promise<string | null> {
  if (endIfNotIntended(record, sessionTrace)) return null
  record.formatting = true
  setState('finalizing')
  sessionTrace.setMeta({ format: 'silent', formatCustom: record.silentFormat === 'custom' || undefined })
  const endFormat = sessionTrace.startCorrection()
  const result = await applyFormat(original, apiKey, config, dictionary)
  endFormat(result.ok ? 'ok' : 'failed', result.serviceTier)
  sessionTrace.mark('llmDone')
  if (sessionPipeline.isAborted) return null
  if (!result.ok) {
    const failure =
      result.reason === 'length' ? '整えた文の長さが元と大きく違うので、貼りませんでした' : '文を整えられませんでした'
    sessionTrace.report('error', failure)
    teardownSession('error', failure, 'error')
    return null
  }
  if (result.text === original) {
    sessionTrace.setMeta({ format: 'unchanged' })
    teardownSession('idle', undefined, 'empty')
    showOverlayNotice({ text: '直すところはありませんでした', tone: 'info' }, AFTER_NOTICE_MS)
    return null
  }
  return result.text
}

/**
 * 選択した英語を日本語に訳す。貼らずに、訳文のウィンドウとクリップボードに出す
 * （読むだけの画面には貼れず、チャットやターミナルでは入力欄に入ってしまうため）
 */
async function finishTranslation(
  original: string,
  config: AppConfig,
  apiKey: string,
  dictionary: readonly DictionaryEntry[],
  record: SessionRecord,
  sessionTrace: LatencyTrace,
  sessionPipeline: TranscriptPipeline
): Promise<void> {
  if (endIfNotIntended(record, sessionTrace)) return
  record.formatting = true
  setState('finalizing')
  sessionTrace.setMeta({ format: 'translate' })
  const endTranslate = sessionTrace.startCorrection()
  const result = await translateToJapanese(original, apiKey, config, dictionary)
  endTranslate(result.ok || result.reason === 'nothing' ? 'ok' : 'failed', result.serviceTier)
  sessionTrace.mark('llmDone')
  if (sessionPipeline.isAborted) return
  if (!result.ok) {
    if (result.reason === 'nothing') {
      sessionTrace.setMeta({ format: 'unchanged' })
      teardownSession('idle', undefined, 'empty')
      showOverlayNotice({ text: '日本語に訳すところはありませんでした', tone: 'info' }, AFTER_NOTICE_MS)
      return
    }
    const failure = '日本語に訳せませんでした'
    sessionTrace.report('error', failure)
    teardownSession('error', failure, 'error')
    return
  }
  copyText(result.text)
  rememberResult(result.text, 'not-pasted')
  sessionTrace.setMeta({ chars: result.text.length })
  saveHistory(record, { raw: original, text: result.text, outcome: 'translated', note: null }, null)
  sessionTrace.report('copied')
  teardownSession('idle', undefined, 'copied')
  showTranslationWindow(result.text)
}

/** 返事をピルに出すときの長さ */
const REPLY_PREVIEW_CHARS = 30

/**
 * Claude Code への返事の後半（感動 B）。待っているフックに返す。
 * 足りない分がある返事は返さない（意図と違う指示で作業を続けさせない）。フックが待つのをやめていたらクリップボードに入れる
 */
function finishReply(
  text: string,
  raw: string,
  record: SessionRecord,
  sessionTrace: LatencyTrace,
  incomplete: { missing: string; outcome: SessionOutcome; pcm: Buffer | null } | null
): void {
  if (incomplete) {
    saveHistory(record, { raw, text, outcome: 'partial', note: `${incomplete.missing}（返事は返していません）` }, incomplete.pcm)
    sessionTrace.report(incomplete.outcome, incomplete.missing)
    teardownSession('error', `${incomplete.missing}。返事は返さず、履歴に残しました`, incomplete.outcome)
    return
  }
  const claim = record.reply
  const delivery = claim ? deliverReply(claim, text) : 'gone'
  sessionTrace.mark('paste')
  sessionTrace.setMeta({ chars: text.length, reply: delivery })
  if (delivery === 'gone') {
    copyText(text)
    saveHistory(record, { raw, text, outcome: 'copied', note: 'Claude Code が待つのをやめていたので、返せませんでした' }, null)
    sessionTrace.report('copied')
    teardownSession('error', `Claude Code が待つのをやめていました。返事はクリップボードに入れました`, 'copied')
    return
  }
  const test = delivery === 'test'
  saveHistory(record, { raw, text, outcome: 'pasted', note: test ? '窓口の試しへの返事です（どこにも送っていません）' : null }, null)
  sessionTrace.report('ok')
  teardownSession('idle', undefined, 'ok')
  const flat = text.replace(/\s+/g, ' ').trim()
  const preview = [...flat].length > REPLY_PREVIEW_CHARS ? `${[...flat].slice(0, REPLY_PREVIEW_CHARS).join('')}…` : flat
  showOverlayNotice(
    test
      ? { title: '試しの返事を受け取りました', text: preview, tone: 'ok' }
      : { title: `${claim?.label ?? 'Claude Code'} に返しました`, text: preview, tone: 'ok' },
    AFTER_NOTICE_MS
  )
}

/**
 * 直すモードの後半（感動 C）。直した文を届ける: 置き換えてよいときは取り消してから貼り、
 * それ以外はクリップボードに入れて理由を出す
 */
async function finishFix(
  fixed: string,
  instruction: string,
  record: SessionRecord,
  sessionTrace: LatencyTrace,
  sessionPipeline: TranscriptPipeline,
  extraNote: string | null = null
): Promise<void> {
  let delivery: Awaited<ReturnType<typeof deliverFix>>
  try {
    delivery = await deliverFix(fixed)
  } catch (err) {
    // キー送出に失敗した。直した文はクリップボードに入っている（取り消しの前でも後でも）
    const message = err instanceof Error ? err.message : '貼り付けに失敗しました'
    saveHistory(record, { raw: instruction, text: fixed, outcome: 'copied', note: joinNotes(extraNote, message) }, null)
    sessionTrace.report('error', message)
    if (!sessionPipeline.isAborted) {
      teardownSession('error', `${message}（直した文はクリップボードに入っています）`, 'error')
    }
    return
  }
  sessionTrace.mark('paste')
  noteFocusAfterPaste(sessionTrace, record)
  // どれだけ置き換えられたか、置き換えなかった理由は何が多いかを見る
  sessionTrace.setMeta({ chars: fixed.length, fixReplaced: delivery.replaced, fixBlocked: delivery.block })
  const reason = delivery.reason ? `${delivery.reason}、置き換えませんでした` : null
  saveHistory(record, { raw: instruction, text: fixed, outcome: delivery.replaced ? 'pasted' : 'copied', note: joinNotes(extraNote, reason) }, null)
  if (sessionPipeline.isAborted) return
  if (!delivery.replaced) {
    sessionTrace.report('copied')
    // ピルは 2 行で切れるので、置き換えなかったことは「クリップボードに入れました」で伝え、理由だけ添える（履歴には全文）
    teardownSession('error', `直した文をクリップボードに入れました。${PASTE_KEY} で貼れます（${delivery.reason}）`, 'copied')
    return
  }
  console.log(`[kotodama] voice fix: replaced the last result (${fixed.length} chars)`)
  sessionTrace.report('ok')
  teardownSession('idle', undefined, 'ok')
}

/** 直前に貼った文を、声で直す録音を始める（感動 C）。録音中・確定処理中は何もしない */
export async function startFixRecording(original: string): Promise<void> {
  await startRecording(original)
}

/** 録音のホットキー・トレイ。send は「止めて送信」のホットキー（止めるときだけ効く） */
export async function toggleRecording(options: { send?: boolean } = {}): Promise<void> {
  if (recording) await stopRecording(options)
  else await startRecording()
}

/** 録音中断。録音中・停止処理中のどちらでも、結果は貼り付けない（補正も中断する）。履歴にも残さない */
function cancelRecording(): void {
  if (!recording && currentState !== 'finalizing') return
  teardownSession('idle', undefined, 'cancel')
}

/** Ctrl ダブルタップ用。finalizing 中は開始しない。Shift を押しながら止めたら送信する（補強 8） */
export function onCtrlKey(info: { shift?: boolean } = {}): void {
  if (recording) void stopRecording({ send: info.shift })
  else if (currentState !== 'finalizing') void startRecording()
}

// --- 長押し録音（補強 10）。global-keys.ts が、押した・確定した・取り消した・離したを知らせる ---

/** 長押しの操作を順に処理する（開始の await が終わってから、確定・取り消し・停止を当てる） */
let holdChain: Promise<void> = Promise.resolve()
/** 押している最中の長押し。離した・取り消したら null */
let activeHold: HoldPress | null = null

/** 長押しのキーを押した。裏で録音を始める（マイクの起動に約 0.3 秒かかるので、確定を待たずに始める） */
export function onHoldPress(): void {
  if (activeHold || isSessionActive()) return
  const press: HoldPress = { cancelled: false, confirmed: false, failure: null }
  activeHold = press
  holdChain = holdChain.then(() => startRecording(null, press)).catch((err) => {
    console.error('[kotodama] hold: could not start:', err instanceof Error ? err.message : err)
  })
}

/** 0.3 秒押し続けた。ピルを出して録音を確定する */
export function onHoldConfirm(): void {
  const press = activeHold
  if (!press) return
  press.confirmed = true
  holdChain = holdChain.then(() => {
    if (sessionHold === press) revealHold()
    else if (press.failure && !isSessionActive()) {
      // 始められなかった理由は、長押しと分かってから出す
      setState('error', press.failure)
      if (press.failure === 'APIキーが未設定です') openSettingsWindow()
    }
  })
}

/** 確定前に離した・ほかのキーを押した（Option+文字など）。何も残さずにやめる */
export function onHoldCancel(): void {
  const press = activeHold
  if (!press) return
  activeHold = null
  press.cancelled = true
  holdChain = holdChain.then(() => {
    if (sessionHold === press && holdHidden) cancelHiddenHold()
  })
}

/** 確定したあとに離した。止めて貼る。Shift を押しながら離したら送信する（補強 8） */
export function onHoldRelease(info: { shift?: boolean } = {}): void {
  const press = activeHold
  if (!press) return
  activeHold = null
  holdChain = holdChain.then(async () => {
    if (sessionHold === press && recording) await stopRecording({ send: info.shift })
  })
}

/** renderer 側の音声初期化失敗をエラー表示する。 */
export function failSessionWithAudioError(message: string): void {
  failSession(`マイク/音声の初期化に失敗: ${message}`)
}

export function closeSession(): void {
  sttSession?.close()
}
