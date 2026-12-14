import { AppConfig } from '@shared/ipc'
import { ChatCompletionResult, requestChatCompletion } from './chat'

/**
 * HTTP 自体の上限。貼り付けの締切は呼び出し側の signal で別途かける
 * （録音中に始めた補正は締切まで時間があるため、ここは長めでよい）。
 */
const LLM_TIMEOUT_MS = 8000

/** 参考として渡す直前区間の最大文字数 */
const CONTEXT_MAX_CHARS = 100

/**
 * 同音異義の定番誤変換を補正するルール辞書。
 * STT が文脈を取り違えやすいものを最小限だけ持つ。常時・オフラインで適用する。
 */
const RULE_DICTIONARY: ReadonlyArray<readonly [RegExp, string]> = [
  [/年のため/g, '念のため'],
  [/念の為/g, '念のため'],
  [/取り合えず/g, 'とりあえず'],
  [/以外と/g, '意外と']
]

/** ルール辞書ベースの補正（コスト・レイテンシゼロ）。LLM 補正が締切に間に合わないときもこの結果を貼る。 */
export function applyRuleDictionary(text: string): string {
  let result = text
  for (const [pattern, replacement] of RULE_DICTIONARY) {
    result = result.replace(pattern, replacement)
  }
  return result
}

const SYSTEM_PROMPT = `あなたは日本語音声文字起こしの後処理アシスタントです。
入力テキストを以下のルールに従って修正し、修正後の本文だけを返してください。

【入力の形式】
- 発話は無音の区切りごとに分けて届きます。入力が途中で切れていることがあります。
- 【直前の文】がある場合、それは文脈を判断するための参考です。出力には含めず、【修正対象】を修正した結果だけを返してください。

【修正すべきこと】
- 同音異義語・同訓異字を文脈に合う漢字に直す（例: 音楽を聞く→聴く、彼に会う/条件に合う）
- 明らかな誤変換を正す（例: 年のため→念のため）
- 送り仮名の表記ゆれを自然な形に統一する
- 文中の切れ目に句読点（、。）が不足していれば最低限補う
- 末尾は、文として完結しているのに句点がない場合だけ「。」を補う。途中で切れている場合は何も足さない

【してはいけないこと】
- 言い回し・語順・文体を変える
- 敬語とタメ口を相互変換する
- 内容を要約・追記・削除する
- ひらがなが自然な語を無理に漢字にする（例: できる、わかる、ことはそのまま）
- 話し言葉を書き言葉に直す

【話者と分野】
話者はソフトウェアエンジニアで、開発・IT の話題が中心です。表記や同音異義語に迷ったら技術分野の語と表記を優先してください。
- 製品・サービス・言語・ライブラリ・ツール名は公式表記にする（例: リアクト→React、タイプスクリプト→TypeScript、ギットハブ→GitHub、ドッカー→Docker）
- 英字略語は大文字の英字にする（例: エーピーアイ→API、シーアイ→CI、ピーアール→PR）
- コマンド・ファイル名・関数名などの識別子は英数字で書く（例: エヌピーエム インストール→npm install）
- 開発でカタカナ表記が定着している語はカタカナのまま（例: デプロイ、コミット、マージ、リポジトリ、サーバー、ブラウザ）
- 同音異義語は、文脈から技術の話と判断できるときは技術用語を選ぶ（例: 改修/回収、仕様/使用、構成/校正、移行/以降、起動/軌道）
- 技術用語の表記を直すのは表記の修正であり、【してはいけないこと】の「言い回しを変える」には当たらない`

/** 設定画面の追加ルールの上限。補正 1 回の時間が停止から貼り付けまでの待ち時間になるため、プロンプトを伸ばしすぎない */
export const CUSTOM_PROMPT_MAX_CHARS = 2000

/**
 * 組み込みの system prompt の末尾に、ユーザーが設定画面で書いた追加ルールを付ける。
 * 固定部分を先頭に揃えておく（プロンプトキャッシュが効くよう、変わる部分は末尾に置く）。
 */
export function withCustomRules(basePrompt: string, customPrompt: string): string {
  const custom = customPrompt.trim().slice(0, CUSTOM_PROMPT_MAX_CHARS)
  if (!custom) return basePrompt
  return `${basePrompt}\n\n【ユーザー指定の用語・表記ルール】（上のルールより優先）\n${custom}`
}

function buildUserContent(text: string, context: string): string {
  const trimmed = context.trim()
  if (!trimmed) return text
  const tail = trimmed.length > CONTEXT_MAX_CHARS ? trimmed.slice(-CONTEXT_MAX_CHARS) : trimmed
  return `【直前の文】\n${tail}\n\n【修正対象】\n${text}`
}

/**
 * 1 区間分のテキスト（ルール辞書補正済み）を LLM で表記補正する。
 * 失敗・タイムアウト・締切による中断のときは null を返し、呼び出し側がルール補正の結果を使う。
 */
export async function correctSegment(
  ruled: string,
  context: string,
  config: AppConfig,
  apiKey: string,
  signal: AbortSignal
): Promise<ChatCompletionResult | null> {
  return requestChatCompletion({
    model: config.correctionModel,
    systemPrompt: withCustomRules(SYSTEM_PROMPT, config.correctionCustomPrompt),
    userContent: buildUserContent(ruled, context),
    apiKey,
    timeoutMs: LLM_TIMEOUT_MS,
    label: 'llm correction',
    signal,
    priority: config.llmPriority
  })
}
