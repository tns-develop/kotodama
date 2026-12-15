/**
 * 音声編集モード（選択テキストを音声指示で書き換える）の LLM 呼び出し。
 */
import { AppConfig } from '@shared/ipc'
import type { DictionaryEntry } from '@shared/dictionary'
import { ChatCompletionResult, requestChatCompletion } from './chat'
import { withCustomRules } from './post-process'

/** 翻訳・構造変換は表記補正より生成量が多いため長めに取る */
const VOICE_EDIT_TIMEOUT_MS = 8000

const SYSTEM_PROMPT = `あなたは「選択されたテキスト」を「音声指示」に従って書き換えるアシスタントです。
入力は「元のテキスト」と「音声指示」の2つです。書き換えた結果の本文だけを返してください。

【判断基準】
- 音声指示が明確な編集指示（例: 箇条書きにして、英語に翻訳して、もっと丁寧にして）の場合は、その指示に従って元のテキストを書き換える。
- 音声指示が指示ではなく元のテキストの言い直し・訂正になっている場合は、音声指示の内容を新しい本文として採用する。
- 判断が難しい場合は編集指示として扱う。

【出力ルール】
- 出力は書き換え後の本文だけ。前置き・説明・引用符・コードブロックは含めない。
- 指示で変更を求められていない部分（言語・文体等）は元のテキストを維持する。

【話者と分野】
- 話者はソフトウェアエンジニアです。音声指示は音声認識の結果なので、技術用語がカタカナや誤変換になっていることがあります。開発・IT の文脈として解釈してください。
- 出力に含める技術用語は、エンジニアが普段書く表記にする（製品・ライブラリ名は公式表記、略語は英字、定着したカタカナ語はカタカナ）。`

/**
 * 選択テキストを音声指示に従って書き換える。失敗時は null。
 * 計測ログに実際の処理区分（Priority が効いたか）を残せるよう、応答の service_tier も返す。
 * 呼び出し側は貼り付けを中止する（選択範囲を壊さないため、元テキストの貼り直しはしない）。
 *
 * 用語辞書は system prompt の用語集としてだけ使う。音声指示には置換をかけない
 * （「クベじゃなくて kube」のような指示が「kube じゃなくて kube」になり、意味が変わるため）。
 */
export async function applyVoiceEdit(
  original: string,
  instruction: string,
  apiKey: string,
  config: AppConfig,
  dictionary: readonly DictionaryEntry[]
): Promise<ChatCompletionResult | null> {
  const result = await requestChatCompletion({
    model: config.correctionModel,
    systemPrompt: withCustomRules(SYSTEM_PROMPT, config.correctionCustomPrompt, dictionary),
    userContent: `【元のテキスト】\n${original}\n\n【音声指示】\n${instruction}`,
    apiKey,
    timeoutMs: VOICE_EDIT_TIMEOUT_MS,
    label: 'voice edit',
    priority: config.llmPriority
  })
  return result
}
