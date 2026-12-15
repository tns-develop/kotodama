/**
 * 録音セッションのライフサイクル管理。
 * 状態（recording / currentState / sttSession）をこのモジュールが所有する。
 */
import { globalShortcut } from 'electron'
import { basename } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  AppConfig,
  CorrectionWait,
  IPC,
  LongRecordingAction,
  RecordingState,
  RecordingStatePayload
} from '@shared/ipc'
import type { DictionaryEntry } from '@shared/dictionary'
import { sttKeywords } from '@shared/models'
import { loadApiKey, loadConfig } from './store'
import { createSttAdapter, SttSession } from './realtime'
import { injectText } from './text-injector'
import { TranscriptPipeline } from './transcript-pipeline'
import { LatencyTrace } from './latency'
import { preconnectChat } from './chat'
import { captureSelectionIfAny } from './selection'
import { ClipboardWatcher } from './clipboard-watch'
import { learnFromSession } from './term-learning'
import { resolveProject, type ProjectResolution } from './project-terms'
import type { ProjectFilesPrompt } from './post-process'
import { applyVoiceEdit } from './voice-edit'
import { setCtrlKeyMode } from './global-keys'
import { ensureMicrophoneAccess, runMacPermissionOnboarding } from './permissions'
import { broadcast, closeLongRecordingDialog, hideOverlay, openLongRecordingDialog, openSettingsWindow, sendToggle, showOverlay } from './windows'
import { updateTray } from './tray'

let sttSession: SttSession | null = null
let recording = false
let currentState: RecordingState = 'idle'
let finalizeTimer: ReturnType<typeof setTimeout> | null = null
let appendedBytes = 0
/** 非 null なら音声編集モード。書き換え対象の選択テキストを保持する */
let editOriginalText: string | null = null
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
/** 停止後に STT の確定が来ないときの保険 */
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

/** PCM を STT セッションへ転送する。 */
export function appendAudio(chunk: ArrayBuffer): void {
  if (!sttSession) return
  appendedBytes += chunk.byteLength
  sttSession.appendAudio(chunk)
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
  return {
    state,
    message,
    mode: editOriginalText ? 'edit' : 'dictate',
    selectionPreview: buildSelectionPreview()
  }
}

function setState(state: RecordingState, message?: string): void {
  currentState = state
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
function lookUpProject(folders: readonly string[]): Promise<ProjectResolution | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn('[kotodama] project lookup timed out')
      resolve(null)
    }, PROJECT_LOOKUP_TIMEOUT_MS)
  })
  const lookup = resolveProject(folders).catch((err) => {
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
 */
function teardownSession(finalState: RecordingState, message?: string): void {
  clearLongRecordingTimers()
  globalShortcut.unregister('Escape')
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
  recording = false
  sttSession?.close()
  sttSession = null
  // マイクを確実に停止
  sendToggle(false)
  setState(finalState, message)
  // エラー時は 6 秒後にピルを隠す
  if (finalState === 'error') {
    console.error('[kotodama] session error:', message ?? '(詳細不明)')
    setTimeout(() => currentState === 'error' && hideOverlay(), 6000)
  } else {
    hideOverlay()
  }
  setCtrlKeyMode('idle')
  // 次のセッションへ持ち越さないようクリアする（上の setState より後なので、
  // このセッションの最終状態は編集モードのまま renderer へ届く）
  editOriginalText = null
}

async function startRecording(): Promise<void> {
  // 選択検出の待ち時間中は recording が false のままなので、多重起動をここで弾く。
  // finalizing 中に始めると、前のセッションの後始末が新しいセッションを止めてしまう
  if (recording || starting || currentState === 'finalizing') return
  starting = true
  // 開始の各段階（選択検出・マイク起動・接続）にかかった時間を計測ログに残す
  const startupAt = performance.now()
  const sinceStart = (): number => Math.round(performance.now() - startupAt)

  const apiKey = loadApiKey()
  if (!apiKey) {
    starting = false
    console.error('[kotodama] session error: APIキーが未設定です')
    setState('error', 'APIキーが未設定です')
    openSettingsWindow()
    return
  }

  const micGranted = await ensureMicrophoneAccess()
  if (!micGranted) {
    starting = false
    console.error('[kotodama] session error: マイク権限がありません')
    setState('error', 'マイク権限がありません')
    return
  }
  // 未許可でも録音は続ける。案内は配布ビルドのウィザードに任せる
  void runMacPermissionOnboarding()

  const config = loadConfig()
  // 前面のエディタで開いているプロジェクトのファイル名を AI 補正に渡す（感動 D）。開始を待たせないよう並行して調べる。
  // 選択の検出（Cmd+C）より前に始め、前面のアプリとウィンドウが変わらないうちに読む
  const projectLookup =
    config.llmCorrection && config.projectFolders.length ? lookUpProject(config.projectFolders) : null
  // 選択テキストがあれば音声編集モードに入る。await を含むため recording=true より前に
  // 済ませる（recording=true から adapter.connect までは同期で通す必要がある）
  editOriginalText = config.voiceEditEnabled ? await captureSelectionIfAny() : null
  if (editOriginalText) {
    console.log(`[kotodama] voice edit mode: ${editOriginalText.length} chars selected`)
  }

  starting = false
  recording = true
  setCtrlKeyMode('stop')
  appendedBytes = 0
  // Escape で中断できるようにする（best-effort）
  globalShortcut.register('Escape', () => cancelRecording())
  setState('connecting')
  showOverlay()

  // このセッションの用語辞書。文字起こしのヒント・置換・補正・音声編集に同じものを渡す。
  // 語の入口が増えたら（プロジェクトの語・学習した語）、ここで足す
  const dictionary: readonly DictionaryEntry[] = config.dictionary
  const keywordCount = sttKeywords(config.model, dictionary).length
  console.log(
    `[kotodama] connecting: model=${config.model}, lang=${config.language || 'auto'}, delay=${config.delay}, keywords=${keywordCount}`
  )

  // teardown で editOriginalText がクリアされても書き換えを完了できるよう、
  // config/apiKey と同様にこのセッションの値をローカルへ固定する
  const editOriginal = editOriginalText
  // ディクテーションの補正は区間ごとに録音中から進める。音声編集は指示文全体が要るので停止後
  const correct = !editOriginal && config.llmCorrection
  const usesLlm = correct || !!editOriginal

  const sessionTrace = new LatencyTrace()
  sessionTrace.setMeta({
    startSelectionMs: sinceStart(),
    mode: editOriginal ? 'edit' : 'dictate',
    // 音声編集モードに入った理由の確認用（選択したつもりがないのに edit になっていないか）
    editChars: editOriginal ? editOriginal.length : undefined,
    stt: config.model,
    delay: config.delay,
    model: usesLlm ? config.correctionModel : undefined,
    priority: usesLlm ? config.llmPriority : undefined,
    wait: correct ? config.correctionWait : undefined,
    level: correct ? config.correctionLevel : undefined,
    // 辞書の語数が待ち時間や誤認識に効いていないかを見るため
    keywords: keywordCount,
    dictTerms: usesLlm ? dictionary.length : undefined
  })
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
          return resolution?.project ? { ...resolution.project, mention: config.projectFileMentions } : null
        })
      : null
  const sessionPipeline = new TranscriptPipeline({
    config,
    apiKey,
    correct,
    dictionary,
    project: sessionProject ?? undefined,
    trace: sessionTrace,
    onDisplayText: (text) => broadcast(IPC.transcriptText, text)
  })
  trace = sessionTrace
  pipeline = sessionPipeline

  const adapter = createSttAdapter(config.model)
  const session = adapter.connect(apiKey, config, dictionary, {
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
    onError: (message) => teardownSession('error', message),
    onClose: () => {
      // 正常終了時は recording=false 済み。録音中の予期しない切断のみ後始末する。
      if (recording) teardownSession('error', '接続が切断されました')
    }
  })
  sttSession = session

  // 録音中にコピーしたテキストを、話していた区間に添える（感動 A の試作）。録音を始めた時点の中身は拾わない
  if (!editOriginal && config.clipboardRefs) {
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

  // マイクは接続と並行して起動する。音声が届き始めた時点で「録音中」にする（開始音もここで鳴る）。
  // 接続が開くまで（keywords を送ったときは設定が通るまで）の音声は realtime.ts が貯めて、まとめて送る
  firstPcmHandler = () => {
    sessionTrace.setMeta({ startMicMs: sinceStart() })
    if (!recording) return
    setState('recording')
    startLongRecordingWatch()
    // ファイル名を渡すプロジェクトをピルに出す（「接続中」に切り替わるときに消されないよう、聞き取り中になってから）
    void sessionProject?.then((project) => {
      if (project && pipeline === sessionPipeline && recording) broadcast(IPC.projectName, project.name)
    })
  }
  sendToggle(true)

  // 停止後の後半（commit → 確定待ち → 補正 → 貼り付け）はこのセッションの値で実行する
  sessionFinisher = () =>
    finishSession(
      session,
      sessionPipeline,
      sessionTrace,
      editOriginal,
      config,
      apiKey,
      usesLlm,
      dictionary,
      sessionProject
    )
}

async function stopRecording(): Promise<void> {
  if (!recording) return
  clearLongRecordingTimers()
  // 停止の直前（見張りの間隔より短い間）にコピーしたものも拾ってから止める
  clipWatcher?.check()
  stopClipWatcher()
  // recording を先に false にして onClose の二重後始末を防ぐ
  recording = false
  trace?.markStop()
  setState('finalizing')
  // worker はマイクを止めた後に audio:end を返す。届いたら（または保険タイマーで）後半へ進む
  sendToggle(false)
  pendingAudioEnd = sessionFinisher
  sessionFinisher = null
  audioEndTimer = setTimeout(() => {
    console.warn('[kotodama] audio:end not received, committing anyway')
    onAudioEnd()
  }, AUDIO_END_FALLBACK_MS)

  // completed が来ない場合のタイムアウト保険（確定がそろった時点で止める）
  finalizeTimer = setTimeout(() => teardownSession('idle'), FINALIZE_TIMEOUT_MS)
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

/**
 * 停止後の後半。必要なときだけ commit し、全区間の確定を待って貼り付ける。
 * teardown（キャンセル・エラー・タイムアウト）されたら pipeline.isAborted で気づいて何もしない。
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
  sessionProject: Promise<ProjectFilesPrompt | null> | null
): Promise<void> {
  sessionTrace.mark('audioEnd')
  sessionTrace.setMeta({ audio: `${(appendedBytes / PCM_BYTES_PER_SEC).toFixed(1)}s` })
  if (usesLlm) preconnectChat()

  // 区切りの無音中に停止した場合、その区間は commit 済みなので commit しない（STT 待ちがなくなる）
  const hasAudio = appendedBytes >= MIN_COMMIT_BYTES
  // 区間がまだ無いときは、発話を検出できていなくても従来どおり全体を commit する（小声の取りこぼし防止）
  const needCommit =
    session.hasUncommittedSpeech || (sessionPipeline.segmentCount === 0 && hasAudio)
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
  // 確定がそろえば保険タイマーは不要。後処理中に発火すると貼り付け前に後始末されてしまう
  clearFinalizeTimer()
  sessionTrace.mark('sttDone')
  // 区間が分かれない・切れすぎるときに閾値を調整するための材料
  const vad = session.vadStats()
  sessionTrace.setMeta({
    segments: sessionPipeline.segmentCount,
    vadAutoCommits: vad.autoCommits,
    vadNoiseDb: vad.noiseDb,
    vadMedianDb: vad.medianDb,
    vadSpeechDb: vad.speechDb,
    vadMaxPauseMs: vad.maxPauseMs,
    vadSpeechPct: vad.speechRatio,
    vadThresholdDb: vad.thresholdDb
  })

  try {
    let text: string
    if (editOriginal) {
      const instruction = sessionPipeline.rawText()
      if (!instruction) {
        teardownSession('idle')
        return
      }
      const endEdit = sessionTrace.startCorrection()
      const result = await applyVoiceEdit(editOriginal, instruction, apiKey, config, dictionary)
      const edited = result?.content ?? null
      endEdit(edited ? 'ok' : 'failed', result?.serviceTier)
      sessionTrace.mark('llmDone')
      if (sessionPipeline.isAborted) return
      // 失敗時は貼り付けない（選択範囲を壊さない）
      if (!edited) {
        teardownSession('error', 'テキストの編集に失敗しました')
        return
      }
      text = edited
    } else {
      text = await sessionPipeline.finalize(
        correctionDeadline(config.correctionWait, sessionTrace, sessionPipeline)
      )
      if (sessionPipeline.isAborted) return
      // 試作の使われ方を見るため（コピーを添えた数）
      if (config.clipboardRefs) sessionTrace.setMeta({ clips: sessionPipeline.clipCount })
      if (!text) {
        teardownSession('idle')
        return
      }
    }
    await injectText(text)
    sessionTrace.mark('paste')
    sessionTrace.setMeta({ chars: text.length })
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
    sessionTrace.report()
  } catch (err) {
    teardownSession('error', err instanceof Error ? err.message : '貼り付けに失敗しました')
    return
  }
  teardownSession('idle')
}

export async function toggleRecording(): Promise<void> {
  if (recording) await stopRecording()
  else await startRecording()
}

/** 録音中断。録音中・停止処理中のどちらでも、結果は貼り付けない（補正も中断する）。 */
function cancelRecording(): void {
  if (!recording && currentState !== 'finalizing') return
  teardownSession('idle')
}

/** Ctrl ダブルタップ用。finalizing 中は開始しない。 */
export function onCtrlKey(): void {
  if (recording) void stopRecording()
  else if (currentState !== 'finalizing') void startRecording()
}

/** renderer 側の音声初期化失敗をエラー表示する。 */
export function failSessionWithAudioError(message: string): void {
  teardownSession('error', `マイク/音声の初期化に失敗: ${message}`)
}

export function closeSession(): void {
  sttSession?.close()
}
