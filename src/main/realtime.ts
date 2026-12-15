import WebSocket from 'ws'
import { AppConfig } from '@shared/ipc'
import type { DictionaryEntry } from '@shared/dictionary'
import { sttKeywordFields, sttLanguageFields } from '@shared/models'
import { SilenceSegmenter, VadStats } from './vad'

export interface SttCallbacks {
  /** commit を送った（無音検出による区切り・停止時の commit の両方）。応答の committed を待つ数に加える */
  onCommitSent: () => void
  /** 音声バッファが 1 区間として確定した */
  onCommitted: (itemId: string) => void
  onDelta: (itemId: string, text: string) => void
  /** 区間の文字起こしが確定した。文字起こしに失敗した区間は空文字で届く */
  onCompleted: (itemId: string, text: string) => void
  /** commit が空振りした（音声が短すぎる） */
  onCommitEmpty: () => void
  onError: (message: string) => void
  onOpen?: () => void
  onClose?: () => void
}

export interface SttSession {
  /** PCM16(24kHz, mono) チャンクを送る */
  appendAudio(pcm: ArrayBuffer | Buffer | Uint8Array): void
  /** 入力バッファを確定し、最終文字起こしを要求する */
  commit(): void
  /** セッションを閉じる */
  close(): void
  readonly isOpen: boolean
  /** 最後の commit 以降に発話が始まっているか（停止時に commit が必要かの判定用） */
  readonly hasUncommittedSpeech: boolean
  /** 無音検出の統計（閾値調整用） */
  vadStats(): VadStats
}

/**
 * モデルを差し替え可能にするための抽象。より優れたモデルが出たら、
 * この interface を実装した別アダプタへ載せ替える。
 */
export interface SttAdapter {
  readonly id: string
  /** dictionary は文字起こしのヒント（keywords）に使う。対応していないモデルには送らない */
  connect(
    apiKey: string,
    config: AppConfig,
    dictionary: readonly DictionaryEntry[],
    cb: SttCallbacks
  ): SttSession
}

const REALTIME_URL = 'wss://api.openai.com/v1/realtime?intent=transcription'

/** 空の音声バッファを commit したときのエラーコード */
const COMMIT_EMPTY_CODE = 'input_audio_buffer_commit_empty'

/**
 * OpenAI Realtime API のストリーミング文字起こし。
 * セキュア構成: main プロセスで ws を張り、Authorization ヘッダで接続する。
 */
export class GptRealtimeWhisperAdapter implements SttAdapter {
  readonly id = 'gpt-realtime-whisper'

  connect(
    apiKey: string,
    config: AppConfig,
    dictionary: readonly DictionaryEntry[],
    cb: SttCallbacks
  ): SttSession {
    // GA(/v1/realtime) では 'OpenAI-Beta: realtime=v1' を送ると Beta API 扱いになり
    // "The Realtime Beta API is no longer supported" で切断される。GA はヘッダ不要。
    const ws = new WebSocket(REALTIME_URL, {
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    })

    // マイクは接続を待たずに起動する。接続確立前に届いた音声は貯めておき、open 後にまとめて送る
    const pending: Buffer[] = []
    let opened = false
    /** 接続前に停止された（commit を頼まれた）。open 後、貯めた音声を送ってから commit する */
    let commitAfterOpen = false
    // 区間の区切りはアプリ側で判断する（vad.ts）。区間ごとに文字起こしが確定するので、
    // 録音中に確定と補正を進められ、停止後に残るのは最後の区間だけになる
    const segmenter = new SilenceSegmenter()

    const sendJson = (payload: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload))
    }

    const sendCommit = (): void => {
      segmenter.reset()
      sendJson({ type: 'input_audio_buffer.commit' })
    }

    /**
     * 入力バッファを commit する。接続中なら open 後に回す（短い発話だけで停止しても取りこぼさない）。
     * 閉じた後は何もしない（応答が来ないものを待たせない）
     */
    const commitBuffer = (): void => {
      if (ws.readyState === WebSocket.CONNECTING) {
        if (commitAfterOpen) return
        commitAfterOpen = true
        cb.onCommitSent()
        return
      }
      if (ws.readyState !== WebSocket.OPEN) return
      sendCommit()
      cb.onCommitSent()
    }

    ws.on('open', () => {
      opened = true
      // 現行GA仕様: audio.input.* にネスト。turn_detection=null で手動 commit。
      // gpt-live-transcribe は turn_detection を受け付けないので、区間の区切りもアプリ側で commit する。
      // keywords（用語辞書の表記）は対応モデルのときだけ足す。< > 改行を含む語があると設定ごと拒否される
      sendJson({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: 24000 },
              transcription: {
                model: config.model,
                ...(config.language ? sttLanguageFields(config.model, config.language) : {}),
                ...sttKeywordFields(config.model, dictionary),
                delay: config.delay
              },
              turn_detection: null
            }
          }
        }
      })
      if (pending.length) {
        sendJson({ type: 'input_audio_buffer.append', audio: Buffer.concat(pending.splice(0)).toString('base64') })
      }
      if (commitAfterOpen) {
        commitAfterOpen = false
        console.log('[kotodama] committing audio recorded before the connection opened')
        sendCommit()
      }
      cb.onOpen?.()
    })

    ws.on('message', (raw: WebSocket.RawData) => {
      let evt: {
        type?: string
        item_id?: string
        delta?: string
        transcript?: string
        error?: { message?: string; code?: string }
        session?: { audio?: { input?: { transcription?: { keywords?: unknown } } } }
      }
      try {
        evt = JSON.parse(raw.toString())
      } catch {
        return
      }
      const type = evt.type ?? ''
      const itemId = evt.item_id ?? ''
      if (type === 'input_audio_buffer.committed') {
        cb.onCommitted(itemId)
      } else if (type === 'session.updated') {
        // 応答に載っている keywords の数（接続時のログの keywords= と比べる）。少なければ、サーバーが受け付けていないおそれがある
        const keywords = evt.session?.audio?.input?.transcription?.keywords
        console.log(`[kotodama] session updated: keywords=${Array.isArray(keywords) ? keywords.length : 0}`)
      } else if (type.endsWith('input_audio_transcription.delta')) {
        if (evt.delta) cb.onDelta(itemId, evt.delta)
      } else if (type.endsWith('input_audio_transcription.completed')) {
        cb.onCompleted(itemId, evt.transcript ?? '')
      } else if (type.endsWith('input_audio_transcription.failed')) {
        // 失敗した区間を待ち続けないよう、空文字で確定扱いにする
        console.error('[kotodama] transcription failed:', evt.error?.message ?? '(詳細不明)')
        cb.onCompleted(itemId, '')
      } else if (type === 'error') {
        const message = evt.error?.message ?? 'Realtime API error'
        // 空 commit は「確定する音声がなかった」だけなので致命的エラーにしない
        if (evt.error?.code === COMMIT_EMPTY_CODE || /buffer too small/i.test(message)) {
          cb.onCommitEmpty()
          return
        }
        cb.onError(message)
      }
    })

    // ハンドシェイク失敗(401/403/429 等)は 'error' だと "Unexpected server response: 401"
    // のような薄い文言しか得られない。'unexpected-response' で本文を読み、APIの
    // 具体的なエラー(invalid_api_key / tier 不足 等)を拾って onError に渡す。
    let handledUnexpected = false
    ws.on('unexpected-response', (_req, res) => {
      handledUnexpected = true
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8')
        let detail = body
        try {
          const parsed = JSON.parse(body) as { error?: { message?: string } }
          if (parsed.error?.message) detail = parsed.error.message
        } catch {
          /* body は素のテキストのまま使う */
        }
        cb.onError(`接続に失敗しました (HTTP ${res.statusCode}): ${detail || '応答本文なし'}`)
      })
    })

    ws.on('error', (err: Error) => {
      // unexpected-response で詳細を出す場合は、後続の薄い error を重複通知しない
      if (handledUnexpected) return
      cb.onError(err.message)
    })
    ws.on('close', () => cb.onClose?.())

    return {
      get isOpen() {
        return ws.readyState === WebSocket.OPEN
      },
      get hasUncommittedSpeech() {
        return segmenter.hasSpeech
      },
      vadStats() {
        return segmenter.stats()
      },
      appendAudio(pcm) {
        const buf = Buffer.isBuffer(pcm)
          ? pcm
          : Buffer.from(pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm))
        const segmentEnded = segmenter.push(buf)
        if (!opened) {
          // 呼び出し側がバッファを使い回しても壊れないよう複製して貯める
          pending.push(Buffer.from(buf))
          return
        }
        sendJson({ type: 'input_audio_buffer.append', audio: buf.toString('base64') })
        if (segmentEnded) {
          console.log(`[kotodama] segment commit: speech ~${segmenter.speechDurationMs}ms`)
          segmenter.countAutoCommit()
          commitBuffer()
        }
      },
      commit() {
        commitBuffer()
      },
      close() {
        try {
          ws.close()
        } catch {
          /* noop */
        }
      }
    }
  }
}

export function createSttAdapter(model: string): SttAdapter {
  switch (model) {
    case 'gpt-realtime-whisper':
    default:
      return new GptRealtimeWhisperAdapter()
  }
}
