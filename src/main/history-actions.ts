/**
 * 履歴の操作（補強 1・4）。トレイ・ホットキー・履歴の画面から呼ぶ。
 *
 * - 貼る: 履歴の文をクリップボードに入れて Cmd/Ctrl+V。録音の開始から貼り付けまでの間はしない
 *   （クリップボードを使うので、録音中のコピーの見張りや貼り付けとぶつかる）
 * - 文字起こしし直す: 残した音声を gpt-transcribe に送り、辞書の置換と（設定が ON なら）AI 補正をかけて履歴を書き換える。
 *   トレイからなら結果をクリップボードに入れてピルで知らせる（前面のアプリが変わっているかもしれないので、勝手には貼らない）
 */
import { clipboard } from 'electron'
import { isPasteable, type RetranscribeResult } from '@shared/history'
import {
  getHistoryEntry,
  isHistoryBusy,
  listHistory,
  readHistoryAudio,
  setHistoryBusy,
  updateHistory
} from './history'
import { isSessionActive } from './recording'
import { pasteOrCopy } from './text-injector'
import { showOverlayNotice } from './windows'
import { loadApiKey, loadConfig } from './store'
import { transcribeFile } from './recovery'
import { applyRuleDictionary, correctSegment } from './post-process'
import { rememberResult } from './voice-fix'

/** トレイのメニューが閉じて、前のアプリにキー入力が戻るのを待つ */
const MENU_CLOSE_MS = 150
/**
 * ホットキーの修飾キーを離すのを待つ。押したまま Cmd+V を送ると、押している Shift などが混ざって
 * 別の操作（Cmd+Shift+V など）になる
 */
const HOTKEY_RELEASE_MS = 350
/** 知らせを出しておく時間 */
const NOTICE_MS = 5000

const PASTE_KEY = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 録音していないときだけ、ピルに知らせを出す */
function notify(text: string, tone: 'info' | 'ok' | 'error', durationMs = NOTICE_MS): void {
  if (isSessionActive()) return
  showOverlayNotice({ text, tone }, durationMs)
}

/** 履歴の文を前面のアプリに貼る。delayMs はメニューが閉じる・修飾キーを離すのを待つ時間 */
export async function pasteHistoryEntry(id: string, delayMs = MENU_CLOSE_MS): Promise<void> {
  const entry = getHistoryEntry(id)
  if (!entry || !isPasteable(entry) || isSessionActive()) return
  await sleep(delayMs)
  if (isSessionActive()) return
  try {
    const result = await pasteOrCopy(entry.text)
    // 貼った文も、声で直す相手にする（感動 C）
    rememberResult(entry.text, result === 'copied' ? 'not-pasted' : null)
    if (result === 'copied') notify(`アクセシビリティの許可がないので貼れませんでした。${PASTE_KEY} で貼ってください`, 'error')
  } catch (err) {
    rememberResult(entry.text, 'not-pasted')
    notify(`貼れませんでした（文はクリップボードに入っています）`, 'error')
    console.error('[kotodama] paste from history failed:', err instanceof Error ? err.message : err)
  }
}

/** 最後の結果をもう一度貼る（ホットキー） */
export async function pasteLatestResult(): Promise<void> {
  if (isSessionActive()) return
  const entry = listHistory().find(isPasteable)
  if (!entry) {
    notify('まだ貼れる結果がありません', 'info')
    return
  }
  await pasteHistoryEntry(entry.id, HOTKEY_RELEASE_MS)
}

/** 履歴の文をクリップボードに入れる（履歴の画面の「コピー」） */
export function copyHistoryEntry(id: string, which: 'text' | 'raw'): boolean {
  const entry = getHistoryEntry(id)
  const value = entry ? (which === 'raw' ? entry.raw : entry.text) : ''
  if (!value.trim()) return false
  clipboard.writeText(value)
  return true
}

/**
 * 残した音声を文字起こしし直す。from=tray なら結果をクリップボードに入れてピルで知らせる。
 * 履歴の画面からなら、画面の一覧が書き換わるだけ（画面にコピーのボタンがある）
 */
export async function retranscribeHistoryEntry(id: string, from: 'tray' | 'window'): Promise<RetranscribeResult> {
  if (isHistoryBusy(id)) return { ok: false, error: '文字起こしし直している最中です' }
  const entry = getHistoryEntry(id)
  if (!entry) return { ok: false, error: '履歴が見つかりません' }
  const pcm = readHistoryAudio(id)
  if (!pcm) return { ok: false, error: '音声が残っていません（音声は 3 日で消えます）' }
  const apiKey = loadApiKey()
  if (!apiKey) return { ok: false, error: 'API キーが未設定です' }
  const config = loadConfig()
  const fromTray = from === 'tray'

  setHistoryBusy(id, true)
  if (fromTray) notify('文字起こしし直しています…', 'info', 0)
  const startedAt = Date.now()
  try {
    const result = await transcribeFile(pcm, apiKey, config, config.dictionary)
    const failure = !result.ok ? result.error : !result.text ? '音声から文が取れませんでした' : null
    if (failure || !result.ok) {
      console.warn(`[kotodama] retranscribe failed: ${failure}`)
      if (fromTray) notify(`文字起こしし直せませんでした: ${failure}`, 'error')
      return { ok: false, error: failure ?? '文字起こしし直せませんでした' }
    }
    let text = applyRuleDictionary(result.text, config.dictionary)
    // 音声編集・直すモードの指示は、元の文を残していないので書き換えには使えない。指示の文だけを残す
    if ((entry.mode === 'dictate' || entry.mode === 'reply') && config.llmCorrection) {
      const corrected = await correctSegment(text, '', config, apiKey, new AbortController().signal, config.dictionary)
      if (corrected) text = corrected.content
    }
    updateHistory(id, {
      raw: result.text,
      text,
      outcome: 'recovered',
      note:
        entry.mode === 'edit'
          ? '音声編集の指示です（編集はしていません）'
          : entry.mode === 'fix'
            ? '直す指示です（直してはいません）'
            : entry.mode === 'reply'
              ? 'Claude Code への返事です（返してはいません）'
              : null,
      hasAudio: false,
      audioSec: null
    })
    console.log(
      `[kotodama] retranscribed: ${(pcm.length / 48000).toFixed(1)}s of audio, ${text.length} chars in ${Date.now() - startedAt}ms`
    )
    // 録音中はクリップボードを使わない（録音中のコピーとして拾われる）。結果は履歴とトレイにある
    if (fromTray && !isSessionActive()) {
      clipboard.writeText(text)
      notify(`文字起こしし直しました。${PASTE_KEY} で貼れます`, 'ok')
    }
    return { ok: true }
  } finally {
    setHistoryBusy(id, false)
  }
}
