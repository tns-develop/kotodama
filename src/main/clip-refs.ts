/**
 * 録音中にコピーしたテキストを、話した文に番号つきで添える（感動 A の試作）。
 * 番号はプログラムが機械的に入れ、コピーした中身は書き換えずに文の末尾に並べる（LLM には渡さない）。
 *
 *   このエラーなんだけど[1]、この関数の待ち方が原因だと思う[2]。
 *
 *   [1] Error: audio:end not received
 *   [2]
 *   ```
 *   async function stopRecording() { ... }
 *   ```
 */

/** 1 回の録音で添えるコピーの数（番号を 1 桁に収める） */
export const CLIPS_MAX = 9
/** 1 つのコピーで添える長さ。ログ全体のような大きなコピーは切る */
export const CLIP_MAX_CHARS = 4000

export interface ClipText {
  /** 添える中身（前後の空行・末尾の空白を除き、上限で切ったもの） */
  text: string
  /** 上限で切った文字数。0 なら切っていない */
  omitted: number
}

/** コピーした文を添える形に整える。空なら null */
export function normalizeClip(raw: string): ClipText | null {
  const text = raw
    .replace(/\r\n?/g, '\n')
    // 先頭の空行と末尾の空白・改行を除く（先頭行の字下げは残す）
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\s+$/, '')
  if (!text.trim()) return null
  if (text.length <= CLIP_MAX_CHARS) return { text, omitted: 0 }
  return { text: text.slice(0, CLIP_MAX_CHARS), omitted: text.length - CLIP_MAX_CHARS }
}

/** 文末の句読点・閉じ括弧。番号はこれらの前に入れる（「〜だけど[1]、」「〜と思う[2]。」） */
const TRAILING_PUNCTUATION = /[\s。、．，.,!?！？…」』）)]+$/

/** 区間の文の末尾に番号を入れる。numbers は昇順 */
export function insertMarkers(text: string, numbers: readonly number[]): string {
  if (!numbers.length) return text
  const markers = numbers.map((n) => `[${n}]`).join('')
  const tail = text.match(TRAILING_PUNCTUATION)?.[0] ?? ''
  // 句読点だけの区間なら、そのまま後ろに付ける
  if (tail.length === text.length) return `${text}${markers}`
  return `${text.slice(0, text.length - tail.length)}${markers}${tail}`
}

/** 中身に含まれるより長いバッククォートで囲む（中身の ``` で囲みが閉じないように） */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  return '`'.repeat(Math.max(3, longest + 1))
}

/** 文の末尾に並べる一覧。1 行のコピーは番号の後ろに続け、複数行はコードブロックで囲む */
export function formatClipList(clips: readonly ClipText[]): string {
  return clips
    .map((clip, i) => {
      const n = i + 1
      const omitted = clip.omitted ? `（以下 ${clip.omitted} 文字を省略）` : ''
      if (!clip.text.includes('\n')) return `[${n}] ${clip.text}${omitted ? ` ${omitted}` : ''}`
      const fence = fenceFor(clip.text)
      return `[${n}]\n${fence}\n${clip.text}\n${fence}${omitted ? `\n${omitted}` : ''}`
    })
    .join('\n')
}
