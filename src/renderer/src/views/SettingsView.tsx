import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getDefaultConfig,
  type AppConfig,
  type CorrectionWait,
  type MacPermissionKind,
  type MacPermissionState,
  type MacPermissionStatus,
  type TranscriptionDelay
} from '@shared/ipc'
import { CORRECTION_MODELS, STT_MODELS } from '@shared/models'
import { eventToAccelerator, isValidAccelerator, keySavedPlaceholder } from '../lib/accelerator'
import { listAudioInputDevices, type AudioInputDevice } from '../lib/audio-devices'

const DELAY_OPTIONS: TranscriptionDelay[] = ['minimal', 'low', 'medium', 'high', 'xhigh']

const CORRECTION_WAIT_OPTIONS: ReadonlyArray<{ value: CorrectionWait; label: string }> = [
  { value: 'quality', label: '品質優先（補正が終わるまで待つ）' },
  { value: 'fast', label: '速さ優先（補正を最大約1秒待って打ち切る）' }
]

/** main 側の CUSTOM_PROMPT_MAX_CHARS と揃える（main でも同じ長さで切る） */
const CUSTOM_PROMPT_MAX_CHARS = 2000

/** 「保存しました」を消すまでの時間 */
const SAVED_MESSAGE_MS = 3000

type MessageTone = 'ok' | 'error' | 'info'

interface FooterMessage {
  text: string
  tone: MessageTone
}

const PERMISSION_LABELS: Record<MacPermissionState, string> = {
  granted: '許可済み',
  denied: '拒否',
  notDetermined: '未設定',
  needsSetup: '要設定',
  unknown: '不明'
}

function permissionBadgeClass(state: MacPermissionState): string {
  if (state === 'granted') return 'perm-badge perm-badge--ok'
  if (state === 'denied') return 'perm-badge perm-badge--bad'
  return 'perm-badge perm-badge--warn'
}

export function SettingsView() {
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [keySaved, setKeySaved] = useState(false)
  const [message, setMessageState] = useState<FooterMessage | null>(null)
  const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [recordingKey, setRecordingKey] = useState(false)
  const [recordingHint, setRecordingHint] = useState('')
  const [macPerms, setMacPerms] = useState<MacPermissionStatus | null>(null)
  const [audioDevices, setAudioDevices] = useState<AudioInputDevice[]>([])

  const refreshAudioDevices = useCallback(async () => {
    setAudioDevices(await listAudioInputDevices())
  }, [])

  const refreshMacPermissions = useCallback(async () => {
    const status = await window.api.getMacPermissions()
    setMacPerms(status)
  }, [])

  /** フッターにメッセージを出す。autoHideMs を渡すとその時間で消す。前の消去タイマーは取り消す */
  const setMessage = useCallback((text: string, tone: MessageTone, autoHideMs?: number): void => {
    if (messageTimer.current) clearTimeout(messageTimer.current)
    messageTimer.current = null
    setMessageState({ text, tone })
    if (autoHideMs) {
      messageTimer.current = setTimeout(() => {
        messageTimer.current = null
        setMessageState(null)
      }, autoHideMs)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (messageTimer.current) clearTimeout(messageTimer.current)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      const loaded = await window.api.getConfig()
      setConfig(loaded)
      setKeySaved(await window.api.hasApiKey())
      await refreshMacPermissions()
      await refreshAudioDevices()
    })()
  }, [refreshMacPermissions, refreshAudioDevices])

  useEffect(() => {
    const onFocus = (): void => {
      void refreshMacPermissions()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshMacPermissions])

  // キー録音: capture フェーズでウィンドウ全体の keydown を捕捉
  useEffect(() => {
    if (!recordingKey) {
      setRecordingHint('')
      return
    }
    window.focus()
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault()
      if (e.repeat) return
      if (e.key === 'Escape') {
        setRecordingKey(false)
        return
      }
      const accel = eventToAccelerator(e)
      if (accel) {
        setConfig((prev) => (prev ? { ...prev, hotkey: accel } : prev))
        setRecordingKey(false)
        return
      }
      setRecordingHint('修飾キー＋通常キーを押してください（例: Ctrl+Shift+R）')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recordingKey])

  // ESC で閉じる（キー録音中は上の capture が優先されるため無視）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (recordingKey) return
      window.api.closeSettings()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [recordingKey])

  const update = <K extends keyof AppConfig>(key: K, value: AppConfig[K]): void => {
    setConfig((prev) => (prev ? { ...prev, [key]: value } : prev))
  }

  const openPane = async (kind: MacPermissionKind): Promise<void> => {
    await window.api.openMacPrivacyPane(kind)
  }

  const requestMic = async (): Promise<void> => {
    await window.api.requestMicAccess()
    await refreshMacPermissions()
    await refreshAudioDevices()
  }

  if (!config) return <div className="settings">読み込み中…</div>

  const isWin = window.api.platform === 'win32'
  const doubleTapLabel = isWin
    ? 'Alt+Ctrl を同時に押して離す（1回で開始 / 録音中も1回で終了）'
    : 'Control ダブルタップで録音開始 / 録音中は Control 1 回で終了'

  const onSave = async (): Promise<void> => {
    const hotkeyEmpty = !config.hotkey.trim()
    if (hotkeyEmpty && !config.doubleControl) {
      setMessage('ホットキーまたはダブルタップのいずれかを有効にしてください', 'error')
      return
    }
    if (!hotkeyEmpty && !isValidAccelerator(config.hotkey)) {
      setMessage('ホットキーが無効です（修飾キー＋通常キーの組み合わせが必要）', 'error')
      return
    }
    try {
      if (apiKeyInput.trim()) {
        await window.api.saveApiKey(apiKeyInput.trim())
        setApiKeyInput('')
        setKeySaved(true)
      }
      const result = await window.api.setConfig({
        model: config.model,
        language: config.language,
        delay: config.delay,
        hotkey: config.hotkey.trim(),
        llmCorrection: config.llmCorrection,
        correctionModel: config.correctionModel,
        correctionWait: config.correctionWait,
        llmPriority: config.llmPriority,
        correctionCustomPrompt: config.correctionCustomPrompt.trim(),
        doubleControl: config.doubleControl,
        soundEnabled: config.soundEnabled,
        microphoneDeviceId: config.microphoneDeviceId,
        voiceEditEnabled: config.voiceEditEnabled
      })
      setConfig(result.config)
      await refreshMacPermissions()
      if (!result.hotkeyOk) {
        setMessage(
          'ホットキーを登録できませんでした（他アプリと競合の可能性）。前の設定に戻しました',
          'error'
        )
        return
      }
      setMessage('保存しました', 'ok', SAVED_MESSAGE_MS)
    } catch (err) {
      setMessage(err instanceof Error ? err.message : '保存に失敗しました', 'error')
    }
  }

  const onReset = (): void => {
    const defaults = getDefaultConfig(window.api.platform)
    setConfig({ ...defaults })
    void refreshMacPermissions()
    setMessage('初期値に戻しました（未保存）', 'info')
  }

  return (
    <div className="settings">
      <div className="settings-body">
        <h1>Kotodama 設定</h1>

        <label className="field">
          <span>OpenAI APIキー {keySaved && <em>(保存済み)</em>}</span>
          <input
            type="password"
            value={apiKeyInput}
            placeholder={keySavedPlaceholder(keySaved)}
            onChange={(e) => setApiKeyInput(e.target.value)}
            autoComplete="off"
          />
          <small>safeStorage で暗号化して保存されます。</small>
        </label>

        <label className="field">
          <span>音声入力モデル</span>
          <select value={config.model} onChange={(e) => update('model', e.target.value)}>
            {STT_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>表記補正・音声編集のモデル</span>
          <select
            value={config.correctionModel}
            onChange={(e) => update('correctionModel', e.target.value)}
          >
            {CORRECTION_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>言語ヒント (空欄で自動判定)</span>
          <input
            type="text"
            value={config.language}
            placeholder="ja"
            onChange={(e) => update('language', e.target.value.trim())}
          />
        </label>

        <label className="field">
          <span>遅延 / 精度 (delay)</span>
          <select
            value={config.delay}
            onChange={(e) => update('delay', e.target.value as TranscriptionDelay)}
          >
            {DELAY_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {d}
                {d === 'minimal' ? '（最速）' : d === 'xhigh' ? '（高精度）' : ''}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>使用するマイク</span>
          <select
            value={config.microphoneDeviceId}
            onChange={(e) => update('microphoneDeviceId', e.target.value)}
          >
            <option value="">システム既定</option>
            {audioDevices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
            {config.microphoneDeviceId &&
              !audioDevices.some((d) => d.deviceId === config.microphoneDeviceId) && (
                <option value={config.microphoneDeviceId}>以前のデバイス（未接続）</option>
              )}
          </select>
          <small>マイク権限許可後にデバイス名が表示されます。</small>
        </label>

        <label className="field field--row">
          <input
            type="checkbox"
            checked={config.llmCorrection}
            onChange={(e) => update('llmCorrection', e.target.checked)}
          />
          <span>漢字変換をLLMで文脈補正する（追加課金あり）</span>
        </label>

        <label className="field">
          <span>補正の待ち方</span>
          <select
            value={config.correctionWait}
            onChange={(e) => update('correctionWait', e.target.value as CorrectionWait)}
          >
            {CORRECTION_WAIT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <small>
            品質優先は停止から貼り付けまで通常2秒前後かかります。速さ優先は2秒弱で貼り付けますが、間に合わなかった部分は補正なしになります。
          </small>
        </label>

        <label className="field">
          <span>補正の用語・表記ルール（任意）</span>
          <textarea
            value={config.correctionCustomPrompt}
            rows={4}
            maxLength={CUSTOM_PROMPT_MAX_CHARS}
            placeholder={'例:\n「くべ」→ kube\n社内サービス名 Kotodama\n英字の前後に空白を入れない'}
            onChange={(e) => update('correctionCustomPrompt', e.target.value)}
          />
          <small>文脈補正と音声編集に使われます。技術用語は空欄でも優先されます。</small>
        </label>

        <div className="field">
          <label className="field--row">
            <input
              type="checkbox"
              checked={config.llmPriority}
              onChange={(e) => update('llmPriority', e.target.checked)}
            />
            <span>LLM の Priority 処理を使う（応答が速くなる / 料金が上がる）</span>
          </label>
          <small>
            文脈補正と音声編集に適用されます。品質優先では貼り付けまでの待ち時間が短くなります。
          </small>
        </div>

        <div className="field">
          <label className="field--row">
            <input
              type="checkbox"
              checked={config.voiceEditEnabled}
              onChange={(e) => update('voiceEditEnabled', e.target.checked)}
            />
            <span>
              テキストを選択してから録音すると、話した指示でその場を書き換える（音声編集モード /
              追加課金あり）
            </span>
          </label>
          <small>録音開始時に選択の有無を確認するため、通常の音声入力の開始が僅かに遅くなります。</small>
        </div>

        <div className="field">
          <span>録音トグルのホットキー</span>
          <div className="hotkey-row">
            <input
              type="text"
              value={config.hotkey}
              placeholder="例: CommandOrControl+Shift+R"
              onChange={(e) => update('hotkey', e.target.value.trim())}
            />
            <button
              type="button"
              className={`record-key${recordingKey ? ' record-key--active' : ''}`}
              onClick={() => setRecordingKey((v) => !v)}
            >
              {recordingKey ? 'キーを押す…' : 'キーを録音'}
            </button>
          </div>
          <small>
            {isWin
              ? '空欄の場合は Alt+Ctrl 1回のみ。「キーを録音」は globalShortcut 用（例: Ctrl+Shift+R）'
              : 'Electron アクセラレータ形式（例: CommandOrControl+Shift+R）。直接入力も可'}
          </small>
          {recordingHint && <small className="recording-hint">{recordingHint}</small>}
        </div>

        <label className="field field--row">
          <input
            type="checkbox"
            checked={config.doubleControl}
            onChange={(e) => update('doubleControl', e.target.checked)}
          />
          <span>{doubleTapLabel}</span>
        </label>

        {macPerms && (
          <section className="permissions">
            <h2>macOS 権限</h2>
            <p className="permissions-note">
              マイクとアクセシビリティを許可してください。オンなのに効かないときは「権限をリセット」で許可を消し、再起動後に取り直します。
            </p>

            <div className="perm-row">
              <div className="perm-info">
                <span className="perm-name">マイク</span>
                <span className={permissionBadgeClass(macPerms.microphone)}>
                  {PERMISSION_LABELS[macPerms.microphone]}
                </span>
              </div>
              <div className="perm-actions">
                <button type="button" className="secondary" onClick={() => void requestMic()}>
                  許可を要求
                </button>
                <button type="button" className="secondary" onClick={() => void openPane('microphone')}>
                  設定を開く
                </button>
              </div>
            </div>

            <div className="perm-row">
              <div className="perm-info">
                <span className="perm-name">アクセシビリティ</span>
                <span className={permissionBadgeClass(macPerms.accessibility)}>
                  {PERMISSION_LABELS[macPerms.accessibility]}
                </span>
                <small>貼り付けと Control ダブルタップに必要</small>
              </div>
              <div className="perm-actions">
                <button type="button" className="secondary" onClick={() => void openPane('accessibility')}>
                  設定を開く
                </button>
              </div>
            </div>

            {macPerms.restartRequired && (
              <div className="perm-row">
                <div className="perm-info">
                  <span className="perm-name">反映</span>
                  <span className="perm-badge perm-badge--warn">再起動が必要</span>
                  <small>アクセシビリティの変更を反映するには再起動してください</small>
                </div>
                <div className="perm-actions">
                  <button type="button" className="secondary" onClick={() => void window.api.relaunchApp()}>
                    Kotodama を再起動
                  </button>
                </div>
              </div>
            )}

            <div className="perm-actions">
              <button type="button" className="secondary" onClick={() => void window.api.resetMacPermissions()}>
                権限をリセット
              </button>
            </div>
          </section>
        )}

        <label className="field field--row">
          <input
            type="checkbox"
            checked={config.soundEnabled}
            onChange={(e) => update('soundEnabled', e.target.checked)}
          />
          <span>録音の開始・終了時に効果音を鳴らす</span>
        </label>
      </div>

      <div className="settings-footer">
        {message && (
          <p className={`message message--${message.tone}`} role="status">
            {message.text}
          </p>
        )}
        <div className="actions">
          <button onClick={() => void onSave()}>保存</button>
          <button className="secondary" onClick={() => window.api.closeSettings()}>
            キャンセル
          </button>
          <button className="secondary" onClick={onReset}>
            初期値に戻す
          </button>
        </div>
      </div>
    </div>
  )
}
