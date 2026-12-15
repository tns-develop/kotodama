import { DICTIONARY_MAX_ENTRIES, DictionaryEntry, hasForbiddenChars } from './dictionary'

/** 既存 config の STT を一度だけ新既定へ寄せるための世代。saveConfig が落とさないよう AppConfig にも載せる。 */
export const MODEL_CATALOG_REV = 1

export const STT_MODELS = [
  { id: 'gpt-live-transcribe', label: 'GPT Live Transcribe' },
  { id: 'gpt-realtime-whisper', label: 'GPT Realtime Whisper' }
] as const

export const DEFAULT_STT_MODEL = STT_MODELS[0].id

/**
 * 残した音声を文字起こしし直すモデル（補強 1。POST /v1/audio/transcriptions に音声ファイルを送る）。
 * 公式が録音の文字起こしに勧めているモデル。$0.0045/分、ファイルは 25MB まで（2026-12-15 に公式ドキュメントで確認）
 */
export const FILE_TRANSCRIBE_MODEL = 'gpt-transcribe'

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

/**
 * 既定は GPT-6 Luna (low)。latency.jsonl の補正 1 回の所要（中央値）で比べて決めた（2026-12-14）:
 * - Luna (none) は low と変わらなかった（1.16 秒 / 6 回 vs 1.20 秒 / 64 回）。時間の大半は推論ではなく
 *   通信の往復と応答が始まるまでの待ちとみられる。速さの利点が見えず、同音異義語の判断が雑になる
 *   おそれもある（質は未検証）ので既定にしなかった。none は 6 回だけの計測なので選択肢には残す
 * - nano は 0.2〜0.3 秒速かった（同じ日で 0.85 秒 / 5 回 vs 1.18 秒 / 17 回。nano は 1 回の録音分だけ）が、
 *   公式で非推奨、料金が Luna より高く、Priority も効かないので既定にしなかった
 * - Luna の中央値は日によって 1.07〜1.78 秒と、モデルの差より日ごとの差のほうが大きい
 */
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
 * 文字起こしのヒント（keywords）を受け付けると公式に書かれているモデル（gpt-transcribe と gpt-live-transcribe。
 * gpt-transcribe は録音の選択肢になく、文字起こしし直すときだけ使う）。gpt-realtime-whisper は対応が書かれていない。
 * 受け付けないモデルに送るとセッションの設定ごと拒否されるおそれがあるので、許可リストで持つ
 */
const STT_KEYWORD_MODELS: ReadonlySet<string> = new Set(['gpt-live-transcribe', FILE_TRANSCRIBE_MODEL])

/** keywords の語数の上限。公式に記載がないので、辞書の上限と同じにしている（要計測） */
export const STT_KEYWORDS_MAX = DICTIONARY_MAX_ENTRIES

export function sttSupportsKeywords(model: string): boolean {
  return STT_KEYWORD_MODELS.has(model)
}

/**
 * 辞書の表記のうち、文字起こしのヒントとして送る語。対応していないモデルでは空。
 * 辞書は登録時に検査しているが、API が拒否する文字（< > 改行）はここでも除く。
 */
export function sttKeywords(model: string, entries: readonly DictionaryEntry[]): string[] {
  if (!sttSupportsKeywords(model)) return []
  const keywords: string[] = []
  for (const entry of entries) {
    if (keywords.length >= STT_KEYWORDS_MAX) break
    const term = entry.term.trim()
    if (!term || hasForbiddenChars(term) || keywords.includes(term)) continue
    keywords.push(term)
  }
  return keywords
}

/** session.update の transcription に足す keywords。送る語がなければ何も足さない */
export function sttKeywordFields(
  model: string,
  entries: readonly DictionaryEntry[]
): { keywords: string[] } | Record<string, never> {
  const keywords = sttKeywords(model, entries)
  return keywords.length ? { keywords } : {}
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
