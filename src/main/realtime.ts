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
  /** 区間の文字起こしが確定した */
  onCompleted: (itemId: string, text: string) => void
  /** 区間の文字起こしに失敗した（onCompleted は呼ばない。受け取った側が空の区間として確定させる） */
  onSegmentFailed: (itemId: string) => void
  /** commit が空振りした（音声が短すぎる） */
  onCommitEmpty: () => void
  onError: (message: string) => void
  /** 最初の接続が開いた */
  onOpen?: () => void
  /** セッションの設定が通り、音声を送り始めた（keywords を送らないときは接続が開いた時点） */
  onReady?: () => void
  /** keywords つきの設定を拒否された。keywords を外してやり直す（録音は続く） */
  onKeywordsRejected?: (message: string) => void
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
 * keywords つきの session.update に応答（session.updated かエラー）が来るのを待つ上限。
 * 過ぎたら応答を待たずに音声を送り始める（keywords を送らないときと同じ動きに戻るだけ）
 */
const SESSION_CONFIG_TIMEOUT_MS = 2000

/**
 * OpenAI Realtime API のストリーミング文字起こし。
 * セキュア構成: main プロセスで ws を張り、Authorization ヘッダで接続する。
 *
 * keywords（用語辞書）を送るときは、session.updated を受けてから音声を送る。keywords の語数の上限は
 * 公式に書かれておらず、拒否されるとセッションの設定ごと通らないため。拒否されたら 1 回だけ keywords を
 * 外してやり直す（ソケットが開いていれば送り直し、閉じられたら張り直す）。それまでの音声は貯めておく。
 */
export class GptRealtimeWhisperAdapter implements SttAdapter {
  readonly id = 'gpt-realtime-whisper'

  connect(
    apiKey: string,
    config: AppConfig,
    dictionary: readonly DictionaryEntry[],
    cb: SttCallbacks
  ): SttSession {
    const keywordFields = sttKeywordFields(config.model, dictionary)
    const hasKeywords = 'keywords' in keywordFields

    // マイクは接続を待たずに起動する。設定が通る前に届いた音声は貯めておき、通ったらまとめて送る
    const pending: Buffer[] = []
    /** 今のソケット。keywords を拒否されて張り直すと替わる。古いソケットから届くイベントは無視する */
    let ws: WebSocket
    /** セッションの設定が通り、音声を送ってよい */
    let ready = false
    /** 設定が通る前に停止された（commit を頼まれた）。通ったら貯めた音声を送ってから commit する */
    let commitAfterReady = false
    /** keywords を外してやり直した（やり直しは 1 回だけ） */
    let keywordsDropped = false
    /** keywords つきの設定の応答を待っている */
    let awaitingConfig = false
    let configTimer: ReturnType<typeof setTimeout> | null = null
    let openedOnce = false
    /** close() を呼んだ。以降、ソケットから届くエラーや切断は知らせない */
    let closedByUs = false
    // 区間の区切りはアプリ側で判断する（vad.ts）。区間ごとに文字起こしが確定するので、
    // 録音中に確定と補正を進められ、停止後に残るのは最後の区間だけになる
    const segmenter = new SilenceSegmenter()

    const sendJson = (payload: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload))
    }

    // 現行GA仕様: audio.input.* にネスト。turn_detection=null で手動 commit。
    // gpt-live-transcribe は turn_detection を受け付けないので、区間の区切りもアプリ側で commit する。
    // keywords（用語辞書の表記）は対応モデルのときだけ足す。< > 改行を含む語があると設定ごと拒否される
    const sessionUpdate = (withKeywords: boolean): unknown => ({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: {
              model: config.model,
              ...(config.language ? sttLanguageFields(config.model, config.language) : {}),
              ...(withKeywords ? keywordFields : {}),
              delay: config.delay
            },
            turn_detection: null
          }
        }
      }
    })

    const sendCommit = (): void => {
      segmenter.reset()
      sendJson({ type: 'input_audio_buffer.commit' })
    }

    const clearConfigTimer = (): void => {
      if (configTimer) {
        clearTimeout(configTimer)
        configTimer = null
      }
    }

    /** 設定が通った。貯めた音声を送り、停止済みなら commit する */
    const markReady = (): void => {
      if (ready) return
      ready = true
      awaitingConfig = false
      clearConfigTimer()
      if (pending.length) {
        sendJson({ type: 'input_audio_buffer.append', audio: Buffer.concat(pending.splice(0)).toString('base64') })
      }
      if (commitAfterReady) {
        commitAfterReady = false
        console.log('[kotodama] committing audio recorded before the session was ready')
        sendCommit()
      }
      cb.onReady?.()
    }

    /** 設定の応答を待つ。応答が来ないまま音声を止め続けないよう、上限を過ぎたら先へ進む */
    const waitForConfig = (socket: WebSocket): void => {
      awaitingConfig = true
      clearConfigTimer()
      configTimer = setTimeout(() => {
        configTimer = null
        if (socket !== ws || ready) return
        console.warn(
          `[kotodama] session.updated not received in ${SESSION_CONFIG_TIMEOUT_MS}ms, sending audio anyway`
        )
        markReady()
      }, SESSION_CONFIG_TIMEOUT_MS)
    }

    /** keywords つきの設定を拒否された。開いていれば keywords なしで送り直す（閉じられたら close で張り直す） */
    const dropKeywords = (message: string): void => {
      keywordsDropped = true
      console.warn(`[kotodama] keywords rejected, retrying without keywords: ${message}`)
      cb.onKeywordsRejected?.(message)
      if (ws.readyState === WebSocket.OPEN) {
        sendJson(sessionUpdate(false))
        waitForConfig(ws)
      }
    }

    /**
     * 入力バッファを commit する。設定が通る前なら通った後に回す（短い発話だけで停止しても取りこぼさない）。
     * 閉じた後は何もしない（応答が来ないものを待たせない）
     */
    const commitBuffer = (): void => {
      if (!ready) {
        if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) return
        if (commitAfterReady) return
        commitAfterReady = true
        cb.onCommitSent()
        return
      }
      if (ws.readyState !== WebSocket.OPEN) return
      sendCommit()
      cb.onCommitSent()
    }

    const openSocket = (withKeywords: boolean): void => {
      // GA(/v1/realtime) では 'OpenAI-Beta: realtime=v1' を送ると Beta API 扱いになり
      // "The Realtime Beta API is no longer supported" で切断される。GA はヘッダ不要。
      const socket = new WebSocket(REALTIME_URL, {
        headers: {
          Authorization: `Bearer ${apiKey}`
        }
      })
      ws = socket

      socket.on('open', () => {
        if (socket !== ws) return
        const first = !openedOnce
        openedOnce = true
        sendJson(sessionUpdate(withKeywords))
        // keywords を送らないときは応答を待たない（今までどおり、すぐ音声を送る）
        if (withKeywords) waitForConfig(socket)
        else markReady()
        if (first) cb.onOpen?.()
      })

      socket.on('message', (raw: WebSocket.RawData) => {
        if (socket !== ws) return
        let evt: {
          type?: string
          item_id?: string
          delta?: string
          transcript?: string
          error?: { message?: string; code?: string; param?: string }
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
          markReady()
        } else if (type.endsWith('input_audio_transcription.delta')) {
          if (evt.delta) cb.onDelta(itemId, evt.delta)
        } else if (type.endsWith('input_audio_transcription.completed')) {
          cb.onCompleted(itemId, evt.transcript ?? '')
        } else if (type.endsWith('input_audio_transcription.failed')) {
          // 失敗した区間を待ち続けないよう、受け取った側が空文字で確定扱いにする（失敗の数も数える）
          console.error('[kotodama] transcription failed:', evt.error?.message ?? '(詳細不明)')
          cb.onSegmentFailed(itemId)
        } else if (type === 'error') {
          const message = evt.error?.message ?? 'Realtime API error'
          // 空 commit は「確定する音声がなかった」だけなので致命的エラーにしない
          if (evt.error?.code === COMMIT_EMPTY_CODE || /buffer too small/i.test(message)) {
            cb.onCommitEmpty()
            return
          }
          // keywords つきの設定の応答待ちに来たエラーは、keywords を拒否されたとみなして外す
          if (awaitingConfig && !keywordsDropped) {
            const where = evt.error?.param ? ` (${evt.error.param})` : ''
            dropKeywords(`${message}${where}`)
            return
          }
          cb.onError(message)
        }
      })

      // ハンドシェイク失敗(401/403/429 等)は 'error' だと "Unexpected server response: 401"
      // のような薄い文言しか得られない。'unexpected-response' で本文を読み、APIの
      // 具体的なエラー(invalid_api_key / tier 不足 等)を拾って onError に渡す。
      let handledUnexpected = false
      socket.on('unexpected-response', (_req, res) => {
        handledUnexpected = true
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          if (socket !== ws || closedByUs) return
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

      socket.on('error', (err: Error) => {
        // unexpected-response で詳細を出す場合は、後続の薄い error を重複通知しない。
        // 自分で閉じた後（接続中の close() で ws が出すエラーを含む）も知らせない
        if (handledUnexpected || closedByUs || socket !== ws) return
        cb.onError(err.message)
      })

      socket.on('close', () => {
        if (socket !== ws) return
        clearConfigTimer()
        // keywords つきの設定が通らないまま閉じられた（拒否と一緒に閉じられたとみなす）。
        // keywords なしで 1 回だけ張り直す。貯めた音声は送っていないので、そのまま新しい接続で送る
        if (!closedByUs && withKeywords && !ready) {
          if (!keywordsDropped) {
            keywordsDropped = true
            console.warn('[kotodama] keywords rejected, retrying without keywords: connection closed')
            cb.onKeywordsRejected?.('connection closed before session.updated')
          }
          console.warn('[kotodama] reconnecting without keywords')
          awaitingConfig = false
          openSocket(false)
          return
        }
        cb.onClose?.()
      })
    }

    openSocket(hasKeywords)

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
        // push は区切りを返しても状態を変えないので、設定待ちの間の区切りは次の push で commit される
        const segmentEnded = segmenter.push(buf)
        if (!ready) {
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
        closedByUs = true
        clearConfigTimer()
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
