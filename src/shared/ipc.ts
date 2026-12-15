import type { DictionaryEntry } from './dictionary'
import type { HistoryListPayload, RetranscribeResult } from './history'
import type { LearningSummary } from './learning'
import type { ProjectFolderStatus } from './project'
import { DEFAULT_HISTORY_MAX } from './history'
import { DEFAULT_CORRECTION_MODEL, DEFAULT_STT_MODEL, MODEL_CATALOG_REV } from './models'

export const IPC = {
  // renderer -> main
  audioPcm: 'audio:pcm',
  /** マイク停止後、最後の PCM の後ろに送る合図。main はこれを受けてすぐ commit する */
  audioEnd: 'audio:end',
  audioError: 'audio:error',
  rendererReady: 'renderer:ready',
  getConfig: 'config:get',
  setConfig: 'config:set',
  hasApiKey: 'apikey:has',
  saveApiKey: 'apikey:save',
  openSettings: 'settings:open',
  closeSettings: 'settings:close',
  permissionsGetStatus: 'permissions:getStatus',
  permissionsOpenPane: 'permissions:openPane',
  permissionsRequestMic: 'permissions:requestMic',
  permissionsRelaunch: 'permissions:relaunch',
  permissionsReset: 'permissions:reset',
  longRecordingResponse: 'longRecording:response',
  /** 覚えた言葉の候補を取る（感動 E） */
  learningSummary: 'learning:summary',
  /** 候補から外す。すぐに記録へ反映する */
  learningDismiss: 'learning:dismiss',
  /** 覚えた直し方の記録をすべて消す */
  learningClear: 'learning:clear',
  /** プロジェクトのフォルダを選ぶダイアログを出す（感動 D） */
  projectPickFolder: 'project:pickFolder',
  /** プロジェクトのフォルダの状態（ファイルの数か、使えない理由） */
  projectInspect: 'project:inspect',
  /** 結果の履歴（補強 4）。一覧を取る */
  historyList: 'history:list',
  historyDelete: 'history:delete',
  historyClear: 'history:clear',
  /** 履歴の文をクリップボードに入れる */
  historyCopy: 'history:copy',
  /** 残した音声を文字起こしし直す（補強 1） */
  historyRetranscribe: 'history:retranscribe',
  /** 履歴の画面を開く */
  historyOpen: 'history:open',
  // main -> renderer
  recordingToggle: 'recording:toggle',
  recordingState: 'recording:state',
  /** オーバーレイ表示用の全文（区間をつないだもの）。受け取るたびに表示を置き換える */
  transcriptText: 'transcript:text',
  /** 録音中にコピーして、文に添えるテキストの数（感動 A の試作） */
  clipCount: 'recording:clips',
  /** AI 補正にファイル名を渡すプロジェクトの名前（感動 D） */
  projectName: 'recording:project',
  /** このセッションで聞き取れなかった区切りの数（補強 1） */
  segmentFailures: 'recording:failures',
  /** 履歴が変わった（一覧を送る） */
  historyChanged: 'history:changed',
  /** 録音の外でピルに出す知らせ（文字起こしし直した結果など）。null で消す */
  overlayNotice: 'overlay:notice'
} as const

export type TranscriptionDelay = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

/** Node.js process.platform と同値。shared は web/node 両 tsconfig から参照される */
export type KotodamaPlatform =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd'

/**
 * 停止後に LLM 補正をどこまで待つか。
 * quality = 最後の区間の補正が終わるまで待つ（補正 1 回につき最大 3.5 秒）/ fast = 補正を最大約 1 秒待って打ち切る
 */
export type CorrectionWait = 'quality' | 'fast'

/**
 * LLM 補正でどこまで整えるか。
 * notation = 表記だけ直す（話し言葉はそのまま）/ fillers = フィラーと言いよどみの繰り返しも消す /
 * rewrite = 言い直しを整理し、読みやすい書き言葉の文にする
 */
export type CorrectionLevel = 'notation' | 'fillers' | 'rewrite'

export interface AppConfig {
  /** ストリーミングSTTモデル。差し替え可能にするため設定で保持 */
  model: string
  /** 言語ヒント (例: "ja")。空文字なら自動判定 */
  language: string
  /** 遅延/精度トレードオフ */
  delay: TranscriptionDelay
  /** 録音トグルのグローバルホットキー (Electron accelerator)。空文字なら未登録 */
  hotkey: string
  /** completed テキストを LLM で文脈補正するか。既定 false */
  llmCorrection: boolean
  /** 表記補正・音声編集の Chat Completions モデル */
  correctionModel: string
  /** 停止後に表記補正の完了をどこまで待つか。既定 quality（音声編集モードには関係しない） */
  correctionWait: CorrectionWait
  /** 表記補正の整える強さ。既定 notation（表記だけ）。音声編集モードには関係しない */
  correctionLevel: CorrectionLevel
  /** 表記補正・音声編集で Priority 処理（service_tier: priority）を使うか。速いが料金増。既定 false */
  llmPriority: boolean
  /** 表記補正・音声編集の system prompt 末尾に付ける追加ルール（用語・表記の好み）。空なら付けない */
  correctionCustomPrompt: string
  /**
   * 用語辞書。文字起こしのヒント・確実な置換・LLM 補正と音声編集の用語集に使う。
   * 「すべて初期値に戻す」の対象外（API キーと同じく利用者のデータとして扱う）
   */
  dictionary: DictionaryEntry[]
  /**
   * LLM 補正の直し方（クベ → kube）と回数を記録し、辞書に入れる候補にするか（感動 E）。既定 true。
   * 記録は userData/learned-terms.json。辞書には設定画面で承認したものだけが入る
   */
  termLearning: boolean
  /**
   * プロジェクトのフォルダ（感動 D）。前面が VS Code 系のエディタで、ウィンドウ名にフォルダ名が出ているとき、
   * そのファイル名の一覧を AI 補正に渡す。macOS だけ。「すべて初期値に戻す」の対象外
   */
  projectFolders: string[]
  /** プロジェクトのファイルを @ 付きのパス（Claude Code のファイル参照の形）で書くか。既定 true */
  projectFileMentions: boolean
  /** 既存 STT を新既定へ寄せ済みか。設定UIには出さない */
  modelCatalogRev: number
  /** 修飾キーで録音開始/終了するか（Windows=Alt+Ctrl 1回、他=Control ダブルタップ開始・1回終了 / uiohook） */
  doubleControl: boolean
  /** 録音開始/終了時に効果音を鳴らすか。既定 true */
  soundEnabled: boolean
  /** 使用するマイクの deviceId。空文字なら OS 既定 */
  microphoneDeviceId: string
  /** 録音開始時に選択テキストを検出し、音声指示で書き換えるか。既定 true */
  voiceEditEnabled: boolean
  /**
   * 録音中にコピーしたテキストを、話していた位置に番号つきで添えるか（感動 A の試作）。既定 false。
   * 音声編集モードでは働かない
   */
  clipboardRefs: boolean
  /**
   * 結果の履歴と、失敗した録音の音声を、暗号化してディスクに残すか（補強 1・4）。既定 true。
   * false でも kotodama を終了するまではメモリに持ち、トレイの「最近の結果」から貼れる
   */
  historyEnabled: boolean
  /** 履歴に残す件数。HISTORY_MAX_OPTIONS のどれか。既定 50 */
  historyMax: number
  /** 最後の結果をもう一度貼るホットキー（Electron accelerator）。空文字なら未登録（既定） */
  pasteLastHotkey: string
  /**
   * 貼ったあとに、今貼った文を声で直せるようにするか（感動 C の試作）。既定 true。
   * macOS では、貼ったあと別の操作をする前に Control を 1 回押すと直す録音になる（Control ダブルタップが ON のとき）。
   * 直すときは取り消し（Cmd+Z）を送ってから直した文を貼る。置き換えてよいと確かめられないときはクリップボードに入れる
   */
  voiceFix: boolean
  /** 直前の結果を声で直すホットキー（Electron accelerator）。空文字なら未登録（既定） */
  fixHotkey: string
}

export function getDefaultConfig(platform: KotodamaPlatform): AppConfig {
  return {
    model: DEFAULT_STT_MODEL,
    language: 'ja',
    delay: 'minimal',
    hotkey: platform === 'win32' ? '' : 'CommandOrControl+Shift+R',
    llmCorrection: false,
    correctionModel: DEFAULT_CORRECTION_MODEL,
    correctionWait: 'quality',
    correctionLevel: 'notation',
    llmPriority: false,
    correctionCustomPrompt: '',
    dictionary: [],
    termLearning: true,
    projectFolders: [],
    projectFileMentions: true,
    modelCatalogRev: MODEL_CATALOG_REV,
    doubleControl: true,
    soundEnabled: true,
    microphoneDeviceId: '',
    voiceEditEnabled: true,
    clipboardRefs: false,
    historyEnabled: true,
    historyMax: DEFAULT_HISTORY_MAX,
    pasteLastHotkey: '',
    voiceFix: true,
    fixHotkey: ''
  }
}

export const DEFAULT_CONFIG: AppConfig = getDefaultConfig('darwin')

/** setConfig の結果。ホットキー登録の成否を UI に伝える。 */
export interface SetConfigResult {
  config: AppConfig
  /** 指定ホットキーの登録に成功したか（失敗時は config.hotkey は直前の有効値に戻る） */
  hotkeyOk: boolean
  /** 「最後の結果をもう一度貼る」の登録に成功したか（失敗時は config.pasteLastHotkey は直前の有効値に戻る） */
  pasteLastHotkeyOk: boolean
  /** 「直前の結果を声で直す」の登録に成功したか（失敗時は config.fixHotkey は直前の有効値に戻る） */
  fixHotkeyOk: boolean
}

export type RecordingState = 'idle' | 'connecting' | 'recording' | 'finalizing' | 'error'

/**
 * 録音セッションの用途。dictate=カーソル位置へ挿入 / edit=選択範囲を音声指示で書き換え /
 * fix=直前に貼った文を音声指示で直す（感動 C）
 */
export type RecordingMode = 'dictate' | 'edit' | 'fix'

export interface RecordingStatePayload {
  state: RecordingState
  message?: string
  mode?: RecordingMode
  /** 編集モード時、書き換え対象の選択テキスト先頭（直すモードでは直す文の先頭。オーバーレイ表示用） */
  selectionPreview?: string
}

/** 録音の外でピルに出す知らせ */
export interface OverlayNotice {
  text: string
  tone: 'info' | 'ok' | 'error'
}

export interface ToggleRecordingPayload {
  active: boolean
}

/** 長期録音確認ダイアログから main への応答 */
export type LongRecordingAction = 'continue' | 'stop'

export type MacPermissionKind = 'microphone' | 'accessibility'

export type MacPermissionState = 'granted' | 'denied' | 'notDetermined' | 'needsSetup' | 'unknown'

export interface MacPermissionStatus {
  microphone: MacPermissionState
  accessibility: MacPermissionState
  /** 許可済みでもフックが起動しない。再起動するまで反映されない */
  restartRequired: boolean
  isPackaged: boolean
}

/** preload が contextBridge で renderer に公開する API */
/** イベント購読の解除関数 */
export type Unsubscribe = () => void

export interface KotodamaApi {
  platform: KotodamaPlatform
  onToggle(cb: (active: boolean) => void): Unsubscribe
  onState(cb: (payload: RecordingStatePayload) => void): Unsubscribe
  onTranscript(cb: (text: string) => void): Unsubscribe
  /** 録音中にコピーして、文に添えるテキストの数 */
  onClips(cb: (count: number) => void): Unsubscribe
  /** AI 補正にファイル名を渡すプロジェクトの名前 */
  onProject(cb: (name: string) => void): Unsubscribe
  /** このセッションで聞き取れなかった区切りの数 */
  onSegmentFailures(cb: (count: number) => void): Unsubscribe
  /** 録音の外でピルに出す知らせ。null で消す */
  onNotice(cb: (notice: OverlayNotice | null) => void): Unsubscribe
  /** 履歴が変わった */
  onHistory(cb: (payload: HistoryListPayload) => void): Unsubscribe
  sendPcm(buf: ArrayBuffer): void
  sendAudioEnd(): void
  reportAudioError(message: string): void
  rendererReady(): void
  getConfig(): Promise<AppConfig>
  setConfig(config: Partial<AppConfig>): Promise<SetConfigResult>
  hasApiKey(): Promise<boolean>
  saveApiKey(key: string): Promise<boolean>
  openSettings(): void
  closeSettings(): void
  /** macOS のみ。他 OS では null */
  getMacPermissions(): Promise<MacPermissionStatus | null>
  openMacPrivacyPane(kind: MacPermissionKind): Promise<void>
  requestMicAccess(): Promise<boolean>
  relaunchApp(): Promise<void>
  resetMacPermissions(): Promise<void>
  respondLongRecording(action: LongRecordingAction): void
  /** 覚えた言葉の候補（保存済みの辞書がすでに扱う語は除く） */
  getLearning(): Promise<LearningSummary>
  dismissLearned(from: string, to: string): Promise<LearningSummary>
  clearLearning(): Promise<LearningSummary>
  /** プロジェクトのフォルダを選ぶ。やめたら null */
  pickProjectFolder(): Promise<string | null>
  inspectProjectFolder(folder: string): Promise<ProjectFolderStatus>
  getHistory(): Promise<HistoryListPayload>
  deleteHistory(id: string): Promise<HistoryListPayload>
  clearHistory(): Promise<HistoryListPayload>
  /** 履歴の文（which=text は貼った文、raw は文字起こしの生の文）をクリップボードに入れる。入れたら true */
  copyHistory(id: string, which: 'text' | 'raw'): Promise<boolean>
  retranscribeHistory(id: string): Promise<RetranscribeResult>
  openHistory(): void
}
