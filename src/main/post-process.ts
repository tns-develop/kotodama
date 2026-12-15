import { AppConfig, CorrectionLevel } from '@shared/ipc'
import { misspellingPattern, type DictionaryEntry } from '@shared/dictionary'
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

type Replacer = (text: string) => string

/** 用語辞書の置換は辞書（セッションごとの配列）ごとに 1 回だけ組み立てて使い回す */
const replacerCache = new WeakMap<readonly DictionaryEntry[], Replacer>()

/**
 * 用語辞書の「誤りやすい書き方 → 表記」をまとめて 1 回で置き換える関数を作る。
 * - 1 本の正規表現にまとめるので、置き換えた結果が別の語でもう一度置き換わることはない
 * - 長い書き方を先に試すので、短い書き方が長い書き方の一部を先に壊さない
 * - 英字は大文字小文字を区別しない。英数字の語の途中では置き換えない（cube が cubes の中で置き換わらない）
 */
function buildReplacer(dictionary: readonly DictionaryEntry[]): Replacer {
  const termByMisspelling = new Map<string, string>()
  for (const entry of dictionary) {
    for (const m of entry.misspellings) {
      const key = m.toLowerCase()
      if (!termByMisspelling.has(key)) termByMisspelling.set(key, entry.term)
    }
  }
  if (!termByMisspelling.size) return (text) => text
  const alternatives = [...termByMisspelling.keys()]
    .sort((a, b) => b.length - a.length)
    .map(misspellingPattern)
  const pattern = new RegExp(alternatives.join('|'), 'giu')
  return (text) => text.replace(pattern, (found) => termByMisspelling.get(found.toLowerCase()) ?? found)
}

function replacerFor(dictionary: readonly DictionaryEntry[]): Replacer {
  let replacer = replacerCache.get(dictionary)
  if (!replacer) {
    replacer = buildReplacer(dictionary)
    replacerCache.set(dictionary, replacer)
  }
  return replacer
}

/**
 * ルール辞書ベースの補正（コスト・レイテンシゼロ）。LLM 補正が締切に間に合わないときもこの結果を貼る。
 * 組み込みの定番誤変換のあとに、用語辞書の誤りやすい書き方を表記に置き換える。
 */
export function applyRuleDictionary(text: string, dictionary: readonly DictionaryEntry[] = []): string {
  let result = text
  for (const [pattern, replacement] of RULE_DICTIONARY) {
    result = result.replace(pattern, replacement)
  }
  if (dictionary.length) result = replacerFor(dictionary)(result)
  return result
}

const PROMPT_HEAD = `あなたは日本語音声文字起こしの後処理アシスタントです。
入力テキストを以下のルールに従って修正し、修正後の本文だけを返してください。

【入力の形式】
- 発話は無音の区切りごとに分けて届きます。入力が途中で切れていることがあります。
- 【直前の文】がある場合、それは文脈を判断するための参考です。出力には含めず、【修正対象】を修正した結果だけを返してください。

【修正すべきこと】
- 同音異義語・同訓異字を文脈に合う漢字に直す（例: 音楽を聞く→聴く、彼に会う/条件に合う）
- 明らかな誤変換を正す（例: 年のため→念のため）
- 送り仮名の表記ゆれを自然な形に統一する
- 文中の切れ目に句読点（、。）が不足していれば最低限補う
- 末尾は、文として完結しているのに句点がない場合だけ「。」を補う。途中で切れている場合は何も足さない`

const PROMPT_DOMAIN = `【話者と分野】
話者はソフトウェアエンジニアで、開発・IT の話題が中心です。表記や同音異義語に迷ったら技術分野の語と表記を優先してください。
- 製品・サービス・言語・ライブラリ・ツール名は公式表記にする（例: リアクト→React、タイプスクリプト→TypeScript、ギットハブ→GitHub、ドッカー→Docker）
- 英字略語は大文字の英字にする（例: エーピーアイ→API、シーアイ→CI、ピーアール→PR）
- コマンド・ファイル名・関数名などの識別子は英数字で書く（例: エヌピーエム インストール→npm install）
- 開発でカタカナ表記が定着している語はカタカナのまま（例: デプロイ、コミット、マージ、リポジトリ、サーバー、ブラウザ）
- 同音異義語は、文脈から技術の話と判断できるときは技術用語を選ぶ（例: 改修/回収、仕様/使用、構成/校正、移行/以降、起動/軌道）
- 技術用語の表記を直すのは表記の修正であり、【してはいけないこと】の「言い回しを変える」には当たらない`

/** 意味を持たないフィラーの例（フィラー除去・文を整えるで共通） */
const FILLER_EXAMPLES = 'えー、えーと、えっと、あの、あのー、うーん、なんか、なんだろう、まあ'

/**
 * 整える強さごとに【修正すべきこと】の末尾に足す項目と、【してはいけないこと】の中身。
 * notation は強さを設定に足す前の SYSTEM_PROMPT と 1 文字も変えない（既定で今までと同じ動作にするため）。
 * 例文は設定画面の例・確認用の例文とは別のものにしている（例文の丸写しで通っても確認にならないため）。
 */
const LEVEL_RULES: Record<CorrectionLevel, { fix: string; dont: string }> = {
  notation: {
    fix: '',
    dont: `- 言い回し・語順・文体を変える
- 敬語とタメ口を相互変換する
- 内容を要約・追記・削除する
- ひらがなが自然な語を無理に漢字にする（例: できる、わかる、ことはそのまま）
- 話し言葉を書き言葉に直す`
  },
  fillers: {
    fix: `
- 意味を持たないフィラー（${FILLER_EXAMPLES} など）を削除する。ただし「あの件」「その日」のように指すものがある「あの」「その」「この」は残す
- 言いよどみで同じ語を繰り返した部分は 1 つにする（例: その、その資料→その資料）
- フィラーを削除した跡に残る余分な読点は取る（例: えーと、資料の、あのー、共有は→資料の共有は）`,
    dont: `- 言い回し・語順・文体を変える
- 言い直しや訂正をまとめる（例: 「水曜、いや木曜に」はそのまま残す）
- 敬語とタメ口を相互変換する
- フィラーと言いよどみの繰り返し以外を要約・追記・削除する
- ひらがなが自然な語を無理に漢字にする（例: できる、わかる、ことはそのまま）
- 話し言葉を書き言葉に直す`
  },
  rewrite: {
    fix: `
- 意味を持たないフィラー（${FILLER_EXAMPLES} など）と、言いよどみの繰り返しを削除する。ただし「あの件」「その日」のように指すものがある「あの」「その」「この」は残す
- 言い直し・訂正は、最後に言い直した内容だけを残す（例: 水曜、いや木曜に集まる→木曜に集まる）
- 話し言葉を、意味を変えずに読みやすい書き言葉の文に整える。「〜で」「〜けど」のような言いさしで終わっていても、内容を言い終えていれば自然な文末にする
- 文末の丁寧さは元の発話に合わせる。どちらとも決められなければです・ます調にする`,
    dont: `- 事実・数値・固有名詞・依頼の内容を追加・削除・要約する（言い直しで取り消された部分を除く）
- 質問・依頼・指示などの文の種類を変える
- 敬語とタメ口を相互変換する
- ひらがなが自然な語を無理に漢字にする（例: できる、わかる、ことはそのまま）`
  }
}

function buildSystemPrompt(level: CorrectionLevel): string {
  const { fix, dont } = LEVEL_RULES[level]
  return `${PROMPT_HEAD}${fix}\n\n【してはいけないこと】\n${dont}\n\n${PROMPT_DOMAIN}`
}

/** 強さごとの system prompt。強さは設定でまれにしか変わらないので、強さごとに先頭からの文が固定される */
const SYSTEM_PROMPTS: Record<CorrectionLevel, string> = {
  notation: buildSystemPrompt('notation'),
  fillers: buildSystemPrompt('fillers'),
  rewrite: buildSystemPrompt('rewrite')
}

/** 表記補正の system prompt。知らない値（手で編集した config.json など）は表記だけとして扱う */
export function correctionSystemPrompt(level: CorrectionLevel): string {
  return SYSTEM_PROMPTS[level] ?? SYSTEM_PROMPTS.notation
}

/** 設定画面の追加ルールの上限。補正 1 回の時間が停止から貼り付けまでの待ち時間になるため、プロンプトを伸ばしすぎない */
export const CUSTOM_PROMPT_MAX_CHARS = 2000

/** 用語辞書を LLM 向けの用語集にする。語がなければ空文字 */
function formatGlossary(dictionary: readonly DictionaryEntry[]): string {
  const lines = dictionary.map((e) =>
    e.misspellings.length ? `- ${e.term}（${e.misspellings.join('、')}）` : `- ${e.term}`
  )
  if (!lines.length) return ''
  return `【用語集】（話者がよく使う語。文中に出てきたら、この表記で書く。括弧内は誤って書き起こされやすい形）\n${lines.join('\n')}`
}

/** AI 補正に渡すプロジェクトのファイル名（感動 D）。前面のエディタで開いているプロジェクトのときだけ */
export interface ProjectFilesPrompt {
  /** フォルダ名 */
  name: string
  /** フォルダからの相対パス */
  files: readonly string[]
  /** パスの先頭に @ を付ける（Claude Code のファイル参照の形） */
  mention: boolean
}

/** プロジェクトのファイル名の一覧と、ファイルを指す言い方をパスに直す指示 */
function formatProjectFiles(project: ProjectFilesPrompt): string {
  const form = project.mention ? '先頭に @ を付けたパス（例: @src/user-service.ts）' : 'パス（例: src/user-service.ts）'
  return `【プロジェクトのファイル】（話者がいま開いているプロジェクト「${project.name}」のファイル。話者がこの一覧のファイルを指していると判断できるときだけ、そのファイルを${form}で書く）
- ファイルは、読み（ティーエス→.ts、ジェイソン→.json）や名前の一部・カタカナで言われることがある（例: ユーザーサービスのティーエス→user-service.ts）
- 一覧にないパスを作らない。どのファイルか決められないときは直さない
- ファイルを指していない普通の語は変えない
- ファイル名をパスに直すのは表記の修正であり、【してはいけないこと】の「言い回しを変える」には当たらない
ファイルの一覧:
${project.files.join('\n')}`
}

/**
 * 組み込みの system prompt の末尾に、ユーザーが設定画面で書いた追加ルールと用語集を付ける。
 * 固定部分を先頭に揃えておく（プロンプトキャッシュが効くよう、変わる部分は末尾に置く）。
 * 並びは「固定部分 → 追加ルール → 用語集 → プロジェクトのファイル」。後ろほど録音ごとに変わりやすい
 */
export function withCustomRules(
  basePrompt: string,
  customPrompt: string,
  dictionary: readonly DictionaryEntry[] = [],
  project: ProjectFilesPrompt | null = null
): string {
  let prompt = basePrompt
  const custom = customPrompt.trim().slice(0, CUSTOM_PROMPT_MAX_CHARS)
  if (custom) prompt += `\n\n【ユーザー指定の用語・表記ルール】（上のルールより優先）\n${custom}`
  const glossary = formatGlossary(dictionary)
  if (glossary) prompt += `\n\n${glossary}`
  if (project?.files.length) prompt += `\n\n${formatProjectFiles(project)}`
  return prompt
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
  signal: AbortSignal,
  dictionary: readonly DictionaryEntry[],
  project: ProjectFilesPrompt | null = null
): Promise<ChatCompletionResult | null> {
  return requestChatCompletion({
    model: config.correctionModel,
    systemPrompt: withCustomRules(
      correctionSystemPrompt(config.correctionLevel),
      config.correctionCustomPrompt,
      dictionary,
      project
    ),
    userContent: buildUserContent(ruled, context),
    apiKey,
    timeoutMs: LLM_TIMEOUT_MS,
    label: 'llm correction',
    signal,
    priority: config.llmPriority
  })
}
