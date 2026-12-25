/**
 * 何も話さずに止めたときの整形（選択した文・直前に貼った文）で使う指示。main と設定画面で共有する。
 * 利用者が設定画面で書き換えられる。空文字は「初期値を使う」
 */

/** 指示の長さの上限 */
export const SILENT_FORMAT_PROMPT_MAX_CHARS = 2000

export const DEFAULT_SILENT_FORMAT_PROMPT = `文章を読みやすく整えてください。
- 元の文にある改行と空行は、そのまま残す。行をつなげて 1 行にまとめない（3 行の文は 3 行以上のまま返す）
- 長い行は話題の切れ目で段落に分け、並列の項目や手順は箇条書きにする
- 句読点の不足と、明らかな誤字・誤変換を直す
- 言葉づかい・語順・文体・言語は元のまま残す。要約・追記・削除はしない
- コード・コマンド・URL・ファイルのパス・数値・固有名詞は変えない
- 元の文が Markdown なら、その記法に合わせる。そうでなければ見出しや太字を足さず、箇条書きは行頭の「- 」だけを使う
- 1 行だけの短い文には改行を足さない。すでに整っている文はそのまま返す`

/** 保存する形にする。空・初期値と同じ文は空文字にし、あとで初期値を改良したときに届くようにする */
export function normalizeSilentFormatPrompt(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim().slice(0, SILENT_FORMAT_PROMPT_MAX_CHARS).trim()
  return text === DEFAULT_SILENT_FORMAT_PROMPT ? '' : text
}
