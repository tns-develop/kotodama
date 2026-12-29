import type { DictionaryEntry } from './dictionary'
import type { HistoryListPayload, RetranscribeResult } from './history'
import type { LearningSummary } from './learning'
import type { ProjectFolderStatus } from './project'
import type { AppProfile, RecentApp } from './profiles'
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
  /** ログイン時に起動するかの OS 側の状態（補強 11） */
  loginItemGet: 'loginItem:get',
  /** 録音を始めたときに前面にあったアプリ（アプリ別の設定の候補。補強 9） */
  recentApps: 'apps:recent',
  /** 訳文のウィンドウに出す文を取る */
  translationGet: 'translation:get',
  /** Claude Code の窓口の状態と、フックの設定例（感動 B） */
  agentStatus: 'agent:status',
  /** フックの設定例をクリップボードに入れる */
  agentCopySnippet: 'agent:copySnippet',
  /** 窓口を試す（読み上げとピルを出し、返事は画面に出すだけ） */
  agentTest: 'agent:test',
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
  /** 訳文が変わった（訳文のウィンドウにだけ送る） */
  translationChanged: 'translation:changed',
  /** 録音の外でピルに出す知らせ（文字起こしし直した結果など）。null で消す */
  overlayNotice: 'overlay:notice',
  /** 入力の音量（0〜1。約 10 回/秒。ピルにだけ送る。補強 6） */
  recordingLevel: 'recording:level',
  /** 停止後の AI 補正の進み具合。null で消す（補強 6） */
  recordingProgress: 'recording:progress'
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
   * 音声編集・直すモードで何も話さずに止めたら、silentFormatPrompt の指示で文を整えるか。既定 true。
   * false なら何もせずに終わる
   */
  formatOnSilence: boolean
  /** 何も話さずに止めたときの指示。空文字なら初期値（shared/format.ts）を使う。既定は空文字 */
  silentFormatPrompt: string
  /**
   * 選択した文が英語のとき、何も話さずに止めたら、整える代わりに日本語に訳すか。既定 true。
   * 訳文は貼らず、ウィンドウに出してクリップボードに入れる。formatOnSilence が false なら働かない
   */
  translateEnglish: boolean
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
  /**
   * ログイン時に起動するか（補強 11）。既定 false。配布ビルドだけ OS に登録する。
   * 読むときは OS 側の状態を返す（システム設定で外されたら false）
   */
  launchAtLogin: boolean
  /**
   * 貼り付けたあと、クリップボードを貼る前の中身に戻すか（補強 5）。既定 false（結果を残す）。
   * 戻せるのは文字・HTML・RTF・画像。戻す前にほかのアプリが書き換えていたら戻さない
   */
  restoreClipboard: boolean
  /**
   * 短い発話（区切りが 15 文字以下で、カタカナ・英字・数字を含まない）は、停止後に AI 補正を待たずに貼るか（補強 7）。
   * 既定 true。補正が先に終わっていれば補正後の文を使う
   */
  quickShortSegments: boolean
  /** アプリ別の設定（補強 9。macOS だけ）。当てはまらないアプリはふだんの設定 */
  appProfiles: AppProfile[]
  /**
   * 止めて送信するホットキー（補強 8。Electron accelerator）。空文字なら未登録（既定）。
   * 録音中なら止めて、貼ったあとに Enter を送る（アプリ別の設定で送信を許したアプリだけ）。待機中なら録音を始める
   */
  sendHotkey: string
  /**
   * 押している間だけ録音するキー（補強 10。macOS だけ）。空文字なら使わない（既定）。
   * 0.3 秒以上押し続けたら録音を確定し、離したら止める。押している間にほかのキーを押したら取り消す
   */
  holdKey: HoldKey
  /**
   * Claude Code の作業が終わったら知らせを受け、声で返事できるようにするか（感動 B の試作）。既定 false。
   * 127.0.0.1 だけで受ける窓口を開く（合言葉つき）
   */
  agentBridge: boolean
  /** 知らせを読み上げるか（macOS の say）。既定 true */
  agentSpeak: boolean
  /** 返事を待つ秒数。AGENT_REPLY_SECONDS のどれか。既定 25 */
  agentReplySeconds: number
}

/** 押している間だけ録音するキー。rightOption=右の Option / rightCommand=右の Command */
export type HoldKey = '' | 'rightOption' | 'rightCommand'

export const AGENT_REPLY_SECONDS = [15, 25, 45] as const
export const DEFAULT_AGENT_REPLY_SECONDS = 25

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
    formatOnSilence: true,
    silentFormatPrompt: '',
    translateEnglish: true,
    clipboardRefs: false,
    historyEnabled: true,
    historyMax: DEFAULT_HISTORY_MAX,
    pasteLastHotkey: '',
    voiceFix: true,
    fixHotkey: '',
    launchAtLogin: false,
    restoreClipboard: false,
    quickShortSegments: true,
    appProfiles: [],
    sendHotkey: '',
    holdKey: '',
    agentBridge: false,
    agentSpeak: true,
    agentReplySeconds: DEFAULT_AGENT_REPLY_SECONDS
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
  /** 「止めて送信」の登録に成功したか（失敗時は config.sendHotkey は直前の有効値に戻る） */
  sendHotkeyOk: boolean
  /** ログイン時の起動を OS に登録できなかったときの理由。登録できた・変えていないなら null */
  loginItemError: string | null
}

export type RecordingState = 'idle' | 'connecting' | 'recording' | 'finalizing' | 'error'

/**
 * 録音セッションの用途。dictate=カーソル位置へ挿入 / edit=選択範囲を音声指示で書き換え /
 * fix=直前に貼った文を音声指示で直す（感動 C）/ reply=Claude Code への返事（貼らずにフックへ返す。感動 B）
 */
export type RecordingMode = 'dictate' | 'edit' | 'fix' | 'reply'

/** 何も話さずに止めたらすること。default=初期値の指示で整える / custom=設定で変えた指示で整える / translate=日本語に訳す */
export type SilentFormat = 'default' | 'custom' | 'translate'

export interface RecordingStatePayload {
  state: RecordingState
  message?: string
  mode?: RecordingMode
  /** 編集モード時、書き換え対象の選択テキスト先頭（直すモードでは直す文の先頭。オーバーレイ表示用） */
  selectionPreview?: string
  /** 当てはめたアプリ別の設定の名前（補強 9） */
  profile?: string
  /** 返事の相手（reply のとき。例: Claude Code（kotodama）） */
  replyTo?: string
  /** 止めたら送信する（補強 8。finalizing のとき） */
  send?: boolean
  /** 何も話さずに止めたらすること */
  silentFormat?: SilentFormat
  /** 何も話さなかったので、文を整えている・訳している（finalizing のとき） */
  formatting?: boolean
}

/** 録音の外でピルに出す知らせ */
export interface OverlayNotice {
  text: string
  tone: 'info' | 'ok' | 'error'
  /** 見出し（Claude Code の知らせでは「Claude Code（プロジェクト名）」） */
  title?: string
  /** 返事を待つ締切（エポック ms）。あれば残り秒数を出す */
  expiresAt?: number
  /** 下に小さく出す操作の案内 */
  hint?: string
}

/** 停止後の AI 補正の進み具合（補強 6） */
export interface CorrectionProgress {
  done: number
  total: number
}

/** ログイン時に起動するかの OS 側の状態（補強 11） */
export interface LoginItemState {
  /** 登録できるか（配布ビルドの macOS・Windows だけ） */
  supported: boolean
  enabled: boolean
  /** macOS のシステム設定で許可を待っている */
  needsApproval: boolean
}

/** Claude Code の窓口の状態（感動 B） */
export interface AgentBridgeStatus {
  enabled: boolean
  running: boolean
  port: number | null
  /** 開けなかった理由 */
  error: string | null
  /** ~/.claude/settings.json に入れるフックの設定例（合言葉を含む）。窓口が動いていなければ null */
  snippet: string | null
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
  /** 入力の音量（0〜1） */
  onLevel(cb: (level: number) => void): Unsubscribe
  /** 停止後の AI 補正の進み具合。null で消す */
  onProgress(cb: (progress: CorrectionProgress | null) => void): Unsubscribe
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
  /** 訳文のウィンドウに出す文 */
  getTranslation(): Promise<string>
  onTranslation(cb: (text: string) => void): Unsubscribe
  getLoginItem(): Promise<LoginItemState>
  /** 録音を始めたときに前面にあったアプリ（新しい順） */
  getRecentApps(): Promise<RecentApp[]>
  getAgentStatus(): Promise<AgentBridgeStatus>
  /** フックの設定例をクリップボードに入れる。入れたら true */
  copyAgentSnippet(): Promise<boolean>
  testAgentBridge(): Promise<void>
}
