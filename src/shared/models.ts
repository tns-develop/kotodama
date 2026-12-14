/** 既存 config の STT を一度だけ新既定へ寄せるための世代。saveConfig が落とさないよう AppConfig にも載せる。 */
export const MODEL_CATALOG_REV = 1

export const STT_MODELS = [
  { id: 'gpt-live-transcribe', label: 'GPT Live Transcribe' },
  { id: 'gpt-realtime-whisper', label: 'GPT Realtime Whisper' }
] as const

export const DEFAULT_STT_MODEL = STT_MODELS[0].id

/**
 * 表記補正・音声編集のモデルの選択肢。設定には id を保存し、API には apiModel を送る
 * （同じモデルを推論の強さ違いで並べるため、id とモデル名を分けている）。
 * gpt-6-luna の reasoning_effort は none / low / medium（既定）/ high / xhigh / max。minimal は 400 になる
 */
export const CORRECTION_MODELS = [
  { id: 'gpt-6-luna', apiModel: 'gpt-6-luna', label: 'GPT-6 Luna (low)', reasoningEffort: 'low' },
  { id: 'gpt-6-luna-none', apiModel: 'gpt-6-luna', label: 'GPT-6 Luna (none)', reasoningEffort: 'none' },
  { id: 'gpt-5.6-luna', apiModel: 'gpt-5.6-luna', label: 'GPT-5.6 Luna (medium)', reasoningEffort: 'medium' },
  { id: 'gpt-5.4-nano', apiModel: 'gpt-5.4-nano', label: 'GPT-5.4 nano' }
] as const

export const DEFAULT_CORRECTION_MODEL = CORRECTION_MODELS[0].id

export type ChatSampling = { reasoning_effort: string } | { temperature: number }

/**
 * whisper は単数 `language`。live-transcribe は `languages` 配列。
 * 両方送るとセッション更新が拒否される。
 */
export function sttLanguageFields(
  model: string,
  language: string
): { language: string } | { languages: string[] } {
  if (model === 'gpt-realtime-whisper') return { language }
  return { languages: [language] }
}

/**
 * 設定のモデル選択（CORRECTION_MODELS の id）を、Chat Completions に送る model と
 * 推論・サンプリングの指定に変換する。一覧にない id はそのままモデル名として送る。
 * Luna は temperature を送ると 400 になりうる。nano に戻したときだけ 0 を送る。
 */
export function chatModelParams(choiceId: string): { model: string } & ChatSampling {
  const found = CORRECTION_MODELS.find((m) => m.id === choiceId)
  if (!found) return { model: choiceId, temperature: 0 }
  if ('reasoningEffort' in found) {
    return { model: found.apiModel, reasoning_effort: found.reasoningEffort }
  }
  return { model: found.apiModel, temperature: 0 }
}
