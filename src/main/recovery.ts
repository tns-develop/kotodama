/**
 * 失敗した録音を救う（補強 1）。録音中の音声をメモリに持ち、失敗したときに履歴へ残す。
 * 残した音声は、トレイと履歴の画面から gpt-transcribe のファイル文字起こしに送り直せる。
 *
 * - 音声は PCM16 24kHz mono。ファイル文字起こしの上限（25MB）に収まるよう、24MiB（約 8.7 分）まで持つ。
 *   それより長い録音は最初の 24MiB だけ残す（長い録音は 2 分ごとに続けるかを確かめているので、ふつうは収まる）
 * - 送るときに WAV の頭を付ける。multipart は自前で組む（net.fetch に FormData を渡せるかに頼らない）
 */
import { net } from 'electron'
import { randomUUID } from 'node:crypto'
import type { AppConfig } from '@shared/ipc'
import type { DictionaryEntry } from '@shared/dictionary'
import { FILE_TRANSCRIBE_MODEL, sttKeywords, sttLanguageFields } from '@shared/models'

/** 24kHz / 16bit / mono の 1 秒あたりのバイト数 */
export const PCM_BYTES_PER_SEC = 48000
const SAMPLE_RATE = 24000
/** 持つ音声の上限。ファイル文字起こしは 25MB まで */
export const RECOVERY_MAX_BYTES = 24 * 1024 * 1024

const TRANSCRIPTIONS_URL = 'https://api.openai.com/v1/audio/transcriptions'
/** ファイル文字起こしを待つ上限。長い録音も数十秒で返る見込みだが、回線が悪いときに備えて長めにとる */
const TRANSCRIBE_TIMEOUT_MS = 120_000

/** 録音中の音声を持つ。上限を超えた分は捨てる */
export class AudioKeeper {
  private readonly chunks: Buffer[] = []
  private bytes = 0
  private truncated = false

  push(chunk: ArrayBuffer | Buffer | Uint8Array): void {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
    if (this.bytes >= RECOVERY_MAX_BYTES) {
      this.truncated = true
      return
    }
    const room = RECOVERY_MAX_BYTES - this.bytes
    const part = buf.length > room ? buf.subarray(0, room) : buf
    if (part.length < buf.length) this.truncated = true
    // 呼び出し側がバッファを使い回しても壊れないよう複製して持つ
    this.chunks.push(Buffer.from(part))
    this.bytes += part.length
  }

  get byteLength(): number {
    return this.bytes
  }

  get wasTruncated(): boolean {
    return this.truncated
  }

  /** 音声をひとつにまとめる。0.3 秒より短ければ null（文字起こしし直す意味がない） */
  take(): Buffer | null {
    if (this.bytes < PCM_BYTES_PER_SEC * 0.3) return null
    return Buffer.concat(this.chunks, this.bytes)
  }
}

/** PCM16 24kHz mono に WAV の頭（44 バイト）を付ける */
export function pcmToWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16) // fmt チャンクの長さ
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * 2, 28) // 1 秒あたりのバイト数
  header.writeUInt16LE(2, 32) // 1 サンプルのバイト数
  header.writeUInt16LE(16, 34) // ビット数
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export interface MultipartField {
  name: string
  value: string
}

/** multipart/form-data の本文を組む。値は文字列の項目と、最後に音声ファイル 1 つ */
export function buildMultipart(
  fields: readonly MultipartField[],
  file: { name: string; filename: string; contentType: string; data: Buffer },
  boundary: string
): Buffer {
  const parts: Buffer[] = []
  for (const field of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`,
        'utf-8'
      )
    )
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      'utf-8'
    ),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8')
  )
  return Buffer.concat(parts)
}

/** ファイル文字起こしに送る項目。言語と用語辞書の表記（keywords）は録音のときと同じものを渡す */
export function transcribeFields(config: AppConfig, dictionary: readonly DictionaryEntry[]): MultipartField[] {
  const fields: MultipartField[] = [
    { name: 'model', value: FILE_TRANSCRIBE_MODEL },
    { name: 'response_format', value: 'json' }
  ]
  if (config.language) {
    const lang = sttLanguageFields(FILE_TRANSCRIBE_MODEL, config.language)
    if ('languages' in lang) for (const code of lang.languages) fields.push({ name: 'languages[]', value: code })
    else fields.push({ name: 'language', value: lang.language })
  }
  for (const keyword of sttKeywords(FILE_TRANSCRIBE_MODEL, dictionary)) {
    fields.push({ name: 'keywords[]', value: keyword })
  }
  return fields
}

/** API キーらしい文字列を伏せる（エラー文に「Incorrect API key provided: sk-...」が入ることがある） */
export function maskSecrets(text: string): string {
  return text.replace(/sk-[\w*-]+/g, 'sk-…')
}

export type TranscribeResult = { ok: true; text: string } | { ok: false; error: string }

/** 音声を gpt-transcribe で文字起こしする。例外は投げない */
export async function transcribeFile(
  pcm: Buffer,
  apiKey: string,
  config: AppConfig,
  dictionary: readonly DictionaryEntry[],
  url = TRANSCRIPTIONS_URL
): Promise<TranscribeResult> {
  const boundary = `kotodama-${randomUUID()}`
  const body = buildMultipart(
    transcribeFields(config, dictionary),
    { name: 'file', filename: 'recording.wav', contentType: 'audio/wav', data: pcmToWav(pcm) },
    boundary
  )
  try {
    const res = await net.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`
      },
      body,
      signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)
    })
    const raw = await res.text()
    let data: { text?: unknown; error?: { message?: string } } = {}
    try {
      data = JSON.parse(raw) as typeof data
    } catch {
      /* 本文が JSON でなければ、下で HTTP の番号だけ出す */
    }
    if (!res.ok) {
      const detail = data.error?.message ?? raw.slice(0, 200)
      return { ok: false, error: maskSecrets(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`) }
    }
    if (typeof data.text !== 'string') return { ok: false, error: '応答に文字起こしの文がありません' }
    return { ok: true, text: data.text.trim() }
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    return {
      ok: false,
      error: timedOut ? `${TRANSCRIBE_TIMEOUT_MS / 1000} 秒たっても返りませんでした` : maskSecrets(err instanceof Error ? err.message : String(err))
    }
  }
}
