import { net, session } from 'electron'
import { chatModelParams } from '@shared/models'

/**
 * OpenAI Chat Completions の単発呼び出し。表記補正（post-process）と
 * 音声編集（voice-edit）で共用する。
 *
 * Node の fetch ではなく Electron の net.fetch（Chromium の通信層）を使う。
 * HTTP/2 で 1 本の接続を使い回せ、アイドル接続も長く保たれるため、
 * preconnectChat() で張った接続を補正リクエストがそのまま使える。
 * 証明書とプロキシは OS の設定に従う。
 */
const OPENAI_ORIGIN = 'https://api.openai.com'
const CHAT_COMPLETIONS_URL = `${OPENAI_ORIGIN}/v1/chat/completions`

export interface ChatCompletionRequest {
  /** 設定のモデル選択（CORRECTION_MODELS の id）。API のモデル名と推論の強さはここから決まる */
  model: string
  systemPrompt: string
  userContent: string
  apiKey: string
  timeoutMs: number
  /** ログに出す処理名（どちらの用途で失敗したか判別するため） */
  label: string
  /** 呼び出し側の締切で中断するためのシグナル。中断はエラーログに出さない */
  signal?: AbortSignal
  /** Priority 処理を要求する（速いが料金増） */
  priority?: boolean
}

export interface ChatCompletionResult {
  content: string
  /** 実際に適用された処理区分（Priority が効いたかの確認用） */
  serviceTier?: string
}

/** 次の Chat Completions 呼び出しに備えて TLS 接続を張っておく（失敗しても本線は止めない）。 */
export function preconnectChat(): void {
  try {
    session.defaultSession.preconnect({ url: OPENAI_ORIGIN, numSockets: 1 })
  } catch (err) {
    console.error('[kotodama] preconnect failed:', err instanceof Error ? err.message : err)
  }
}

/**
 * 応答本文を返す。タイムアウト・中断・失敗時は null を返す（例外は投げない）。
 * 呼び出し側でフォールバックさせ、音声入力の本線を止めないための方針。
 */
export async function requestChatCompletion({
  model,
  systemPrompt,
  userContent,
  apiKey,
  timeoutMs,
  label,
  signal,
  priority
}: ChatCompletionRequest): Promise<ChatCompletionResult | null> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
  try {
    const res = await net.fetch(CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        ...chatModelParams(model),
        ...(priority ? { service_tier: 'priority' } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ]
      }),
      signal: combined
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      console.error(`[kotodama] ${label} failed: HTTP ${res.status} ${body.slice(0, 300)}`)
      return null
    }
    const data = (await res.json()) as {
      service_tier?: string
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = data.choices?.[0]?.message?.content?.trim()
    return content ? { content, serviceTier: data.service_tier } : null
  } catch (err) {
    // 締切による中断は想定内の動作なのでエラー扱いしない
    if (signal?.aborted) return null
    const reason = timeoutSignal.aborted ? `timeout (${timeoutMs}ms)` : err instanceof Error ? err.message : err
    console.error(`[kotodama] ${label} error:`, reason)
    return null
  }
}
