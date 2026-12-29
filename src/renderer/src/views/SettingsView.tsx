import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getDefaultConfig,
  type AppConfig,
  type MacPermissionKind,
  type MacPermissionStatus
} from '@shared/ipc'
import { normalizeSilentFormatPrompt } from '@shared/format'
import { isCoveredByDictionary, type LearnedCandidate, type LearningSummary } from '@shared/learning'
import { isValidAccelerator } from '../lib/accelerator'
import { listAudioInputDevices, type AudioInputDevice } from '../lib/audio-devices'
import { CategoryIcon, type CategoryIconName } from './settings/controls'
import { AgentPanel } from './settings/AgentPanel'
import { AppProfilesPanel } from './settings/AppProfilesPanel'
import { CorrectionPanel } from './settings/CorrectionPanel'
import {
  DictionaryPanel,
  EMPTY_DICTIONARY_DRAFT,
  pendingDraftMessage,
  type DictionaryDraft
} from './settings/DictionaryPanel'
import { GeneralPanel } from './settings/GeneralPanel'
import { HotkeyPanel } from './settings/HotkeyPanel'
import { PermissionsPanel, permissionsNeedAttention } from './settings/PermissionsPanel'
import { SpeechPanel } from './settings/SpeechPanel'
import type { UpdateConfig } from './settings/types'
import './settings/settings.css'

/** 「保存しました」などの結果を消すまでの時間 */
const RESULT_MESSAGE_MS = 3000

type MessageTone = 'ok' | 'error' | 'info'

interface FooterMessage {
  text: string
  tone: MessageTone
}

/** カテゴリの id はアイコン名を兼ねる */
type Category = CategoryIconName

const CATEGORIES: ReadonlyArray<{ id: Category; label: string; macOnly?: boolean }> = [
  { id: 'general', label: '一般' },
  { id: 'speech', label: '音声認識' },
  { id: 'correction', label: 'AI補正' },
  { id: 'dictionary', label: '辞書' },
  { id: 'apps', label: 'アプリ別', macOnly: true },
  { id: 'hotkey', label: 'ホットキー' },
  { id: 'agent', label: 'Claude Code' },
  { id: 'permissions', label: '権限', macOnly: true }
]

/** 辞書のような配列は中身で比べる（編集して元に戻したら「未保存の変更」を消すため） */
function isSameConfig(a: AppConfig, b: AppConfig): boolean {
  return (Object.keys(a) as Array<keyof AppConfig>).every(
    (key) => a[key] === b[key] || JSON.stringify(a[key]) === JSON.stringify(b[key])
  )
}

export function SettingsView() {
  const [category, setCategory] = useState<Category>('general')
  const [config, setConfig] = useState<AppConfig | null>(null)
  /** 最後に読み込んだ / 保存した内容。未保存の変更があるかの判定に使う */
  const [savedConfig, setSavedConfig] = useState<AppConfig | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [keySaved, setKeySaved] = useState(false)
  const [message, setMessageState] = useState<FooterMessage | null>(null)
  const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [macPerms, setMacPerms] = useState<MacPermissionStatus | null>(null)
  const [audioDevices, setAudioDevices] = useState<AudioInputDevice[]>([])
  /** 辞書の書きかけ（追加欄・編集中・まとめて追加）。カテゴリを切り替えても残す */
  const [dictDraft, setDictDraft] = useState<DictionaryDraft>(EMPTY_DICTIONARY_DRAFT)
  /** フッターに出ているのが辞書の書きかけのエラーか。書きかけを片付けたら消すため */
  const draftErrorShown = useRef(false)
  /** 覚えた言葉の候補（感動 E）。録音のたびに増えるので、画面に戻ったときにも読み直す */
  const [learning, setLearning] = useState<LearningSummary | null>(null)

  const refreshLearning = useCallback(async () => {
    setLearning(await window.api.getLearning())
  }, [])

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
    draftErrorShown.current = false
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

  const draftMessage = config ? pendingDraftMessage(dictDraft, config.dictionary) : null

  // 書きかけを片付けたら（追加した・欄を空にした）、保存を止めたときのエラーを消す
  useEffect(() => {
    if (draftMessage || !draftErrorShown.current) return
    draftErrorShown.current = false
    setMessageState(null)
  }, [draftMessage])

  // BrowserWindow の title は index.html の <title> で上書きされるため、こちらで付け直す
  useEffect(() => {
    document.title = 'Kotodama 設定'
  }, [])

  useEffect(() => {
    void (async () => {
      // 「未設定」の表示が一瞬出ないよう、キーの有無と設定は揃ってから反映する
      const [loaded, hasKey] = await Promise.all([window.api.getConfig(), window.api.hasApiKey()])
      setConfig(loaded)
      setSavedConfig(loaded)
      setKeySaved(hasKey)
      await refreshMacPermissions()
      await refreshAudioDevices()
      await refreshLearning()
    })()
  }, [refreshMacPermissions, refreshAudioDevices, refreshLearning])

  useEffect(() => {
    const onFocus = (): void => {
      void refreshMacPermissions()
      void refreshLearning()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshMacPermissions, refreshLearning])

  // ESC で閉じる。キー録音が使った ESC（defaultPrevented）と、その押しっぱなしの続きは無視する
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.repeat) return
      window.api.closeSettings()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const update = useCallback<UpdateConfig>((key, value) => {
    setConfig((prev) => (prev ? { ...prev, [key]: value } : prev))
  }, [])

  const dismissLearned = async (candidate: LearnedCandidate): Promise<void> => {
    setLearning(await window.api.dismissLearned(candidate.from, candidate.to))
  }

  const clearLearning = async (): Promise<void> => {
    if (!window.confirm('覚えた直し方の記録をすべて消します。辞書に入れた語はそのまま残ります。')) return
    setLearning(await window.api.clearLearning())
  }

  const openPane = async (kind: MacPermissionKind): Promise<void> => {
    await window.api.openMacPrivacyPane(kind)
  }

  const requestMic = async (): Promise<void> => {
    await window.api.requestMicAccess()
    await refreshMacPermissions()
    await refreshAudioDevices()
  }

  if (!config || !savedConfig) return <div className="settings settings--loading">読み込み中…</div>

  // 辞書の書きかけも「未保存の変更」として知らせる（保存しても反映されないので、保存は止める）
  const isDirty =
    apiKeyInput.trim() !== '' || !isSameConfig(config, savedConfig) || draftMessage !== null

  /** ホットキーのエラー。別のカテゴリを見ていても直せるよう、ホットキーの画面へ切り替える */
  const showHotkeyError = (text: string): void => {
    setCategory('hotkey')
    setMessage(text, 'error')
  }

  const onSave = async (): Promise<void> => {
    // 欄に打っただけの語は一覧に入っていないので、黙って捨てずに知らせる
    if (draftMessage) {
      setCategory('dictionary')
      setMessage(draftMessage, 'error')
      draftErrorShown.current = true
      return
    }
    const hotkeyEmpty = !config.hotkey.trim()
    if (hotkeyEmpty && !config.doubleControl) {
      showHotkeyError('ホットキーまたはダブルタップのいずれかを有効にしてください')
      return
    }
    if (!hotkeyEmpty && !isValidAccelerator(config.hotkey)) {
      showHotkeyError('ホットキーが無効です（修飾キー＋通常キーの組み合わせが必要）')
      return
    }
    const pasteLast = config.pasteLastHotkey.trim()
    if (pasteLast && !isValidAccelerator(pasteLast)) {
      showHotkeyError('「最後の結果をもう一度貼る」のホットキーが無効です（修飾キー＋通常キーの組み合わせが必要）')
      return
    }
    if (pasteLast && pasteLast === config.hotkey.trim()) {
      showHotkeyError('「最後の結果をもう一度貼る」に、録音のホットキーと同じキーは使えません')
      return
    }
    const fixKey = config.fixHotkey.trim()
    if (fixKey && !isValidAccelerator(fixKey)) {
      showHotkeyError('「直前の結果を声で直す」のホットキーが無効です（修飾キー＋通常キーの組み合わせが必要）')
      return
    }
    if (fixKey && (fixKey === config.hotkey.trim() || fixKey === pasteLast)) {
      showHotkeyError('「直前の結果を声で直す」に、ほかのホットキーと同じキーは使えません')
      return
    }
    const sendKey = config.sendHotkey.trim()
    if (sendKey && !isValidAccelerator(sendKey)) {
      showHotkeyError('「止めて送信」のホットキーが無効です（修飾キー＋通常キーの組み合わせが必要）')
      return
    }
    if (sendKey && (sendKey === config.hotkey.trim() || sendKey === pasteLast || sendKey === fixKey)) {
      showHotkeyError('「止めて送信」に、ほかのホットキーと同じキーは使えません')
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
        correctionLevel: config.correctionLevel,
        llmPriority: config.llmPriority,
        correctionCustomPrompt: config.correctionCustomPrompt.trim(),
        dictionary: config.dictionary,
        termLearning: config.termLearning,
        projectFolders: config.projectFolders,
        projectFileMentions: config.projectFileMentions,
        doubleControl: config.doubleControl,
        soundEnabled: config.soundEnabled,
        microphoneDeviceId: config.microphoneDeviceId,
        voiceEditEnabled: config.voiceEditEnabled,
        formatOnSilence: config.formatOnSilence,
        silentFormatPrompt: normalizeSilentFormatPrompt(config.silentFormatPrompt),
        translateEnglish: config.translateEnglish,
        voiceFix: config.voiceFix,
        fixHotkey: fixKey,
        clipboardRefs: config.clipboardRefs,
        historyEnabled: config.historyEnabled,
        historyMax: config.historyMax,
        pasteLastHotkey: pasteLast,
        launchAtLogin: config.launchAtLogin,
        restoreClipboard: config.restoreClipboard,
        quickShortSegments: config.quickShortSegments,
        appProfiles: config.appProfiles.map((p) => ({ ...p, name: p.name.trim(), instructions: p.instructions.trim() })),
        sendHotkey: sendKey,
        holdKey: config.holdKey,
        agentBridge: config.agentBridge,
        agentSpeak: config.agentSpeak,
        agentReplySeconds: config.agentReplySeconds
      })
      setConfig(result.config)
      setSavedConfig(result.config)
      await refreshMacPermissions()
      // 辞書に入れた候補の記録は、保存したときに main が消す
      await refreshLearning()
      if (!result.hotkeyOk) {
        showHotkeyError(
          'ホットキーを登録できませんでした（他アプリと競合の可能性）。前の設定に戻しました'
        )
        return
      }
      if (!result.pasteLastHotkeyOk) {
        showHotkeyError(
          '「最後の結果をもう一度貼る」のホットキーを登録できませんでした（他アプリと競合の可能性）。前の設定に戻しました'
        )
        return
      }
      if (!result.fixHotkeyOk) {
        showHotkeyError(
          '「直前の結果を声で直す」のホットキーを登録できませんでした（他アプリと競合の可能性）。前の設定に戻しました'
        )
        return
      }
      if (!result.sendHotkeyOk) {
        showHotkeyError(
          '「止めて送信」のホットキーを登録できませんでした（他アプリと競合の可能性）。前の設定に戻しました'
        )
        return
      }
      if (result.loginItemError) {
        setCategory('general')
        setMessage(`${result.loginItemError}（ほかの設定は保存しました）`, 'error')
        return
      }
      setMessage('保存しました', 'ok', RESULT_MESSAGE_MS)
    } catch (err) {
      setMessage(err instanceof Error ? err.message : '保存に失敗しました', 'error')
    }
  }

  /**
   * 辞書・プロジェクトのフォルダ・アプリ別の設定は、API キーと同じく利用者のデータなので残す。
   * ログイン時の起動も、OS に登録している状態なので変えない
   */
  const onReset = (): void => {
    const defaults = getDefaultConfig(window.api.platform)
    setConfig({
      ...defaults,
      dictionary: config.dictionary,
      projectFolders: config.projectFolders,
      appProfiles: config.appProfiles,
      launchAtLogin: config.launchAtLogin
    })
    void refreshMacPermissions()
    setMessage(
      'すべて初期値に戻しました（辞書・プロジェクトのフォルダ・アプリ別の設定・ログイン時の起動・API キーはそのまま。未保存）',
      'info',
      RESULT_MESSAGE_MS
    )
  }

  const isMac = window.api.platform === 'darwin'
  const categories = CATEGORIES.filter((c) => isMac || !c.macOnly)
  // 画面で辞書に入れた（まだ保存していない）候補は数えない
  const candidateCount =
    learning?.candidates.filter((c) => !isCoveredByDictionary(c, config.dictionary)).length ?? 0
  const attention: Partial<Record<Category, string>> = {
    general: keySaved ? undefined : 'API キーが未設定です',
    dictionary: draftMessage ?? undefined,
    permissions: permissionsNeedAttention(macPerms) ? '確認が必要な権限があります' : undefined
  }

  // 結果やエラーを優先し、何もなければ未保存の変更を知らせる
  const footerMessage: FooterMessage | null =
    message ?? (isDirty ? { text: '未保存の変更があります', tone: 'info' } : null)

  return (
    <div className="settings">
      <nav className="settings-sidebar" aria-label="設定のカテゴリ">
        {categories.map((c) => (
          <button
            key={c.id}
            type="button"
            className="category"
            aria-current={c.id === category ? 'page' : undefined}
            title={attention[c.id]}
            onClick={() => setCategory(c.id)}
          >
            <CategoryIcon name={c.id} />
            <span>{c.label}</span>
            {c.id === 'dictionary' && candidateCount > 0 && (
              <span className="category-count" title={`覚えた言葉の候補が ${candidateCount} 件あります`}>
                {candidateCount}
              </span>
            )}
            {attention[c.id] && (
              <span className="category-dot" role="img" aria-label={attention[c.id]} />
            )}
          </button>
        ))}
      </nav>

      {/* key を変えて作り直し、カテゴリを切り替えたらスクロール位置を先頭へ戻す */}
      <main className="settings-body" key={category}>
        <h1>{CATEGORIES.find((c) => c.id === category)?.label}</h1>
        {category === 'general' && (
          <GeneralPanel
            config={config}
            update={update}
            apiKeyInput={apiKeyInput}
            onApiKeyInput={setApiKeyInput}
            keySaved={keySaved}
          />
        )}
        {category === 'speech' && (
          <SpeechPanel config={config} update={update} audioDevices={audioDevices} />
        )}
        {category === 'correction' && <CorrectionPanel config={config} update={update} />}
        {category === 'dictionary' && (
          <DictionaryPanel
            config={config}
            update={update}
            draft={dictDraft}
            setDraft={setDictDraft}
            learning={learning}
            onDismissLearned={(candidate) => void dismissLearned(candidate)}
            onClearLearning={() => void clearLearning()}
          />
        )}
        {category === 'apps' && <AppProfilesPanel config={config} update={update} />}
        {category === 'hotkey' && <HotkeyPanel config={config} update={update} />}
        {category === 'agent' && <AgentPanel config={config} update={update} savedConfig={savedConfig} />}
        {category === 'permissions' && (
          <PermissionsPanel
            perms={macPerms}
            onRequestMic={() => void requestMic()}
            onOpenPane={(kind) => void openPane(kind)}
          />
        )}
      </main>

      <footer className="settings-footer">
        <button type="button" className="btn btn--plain" onClick={onReset}>
          すべて初期値に戻す
        </button>
        <p className={`message message--${footerMessage?.tone ?? 'info'}`} role="status">
          {footerMessage?.text}
        </p>
        <button type="button" className="btn" onClick={() => window.api.closeSettings()}>
          キャンセル
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void onSave()}>
          保存
        </button>
      </footer>
    </div>
  )
}
