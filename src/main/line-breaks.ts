/**
 * 整形した文に、元の文の改行を戻す。
 *
 * LLM に「改行を残す」と指示しても、行をつなげて返すことがある。元の文と整形後の文を 1 文字ずつ対応づけ、
 * 元は改行だったのに改行がなくなった所へ、元と同じ数の改行を入れる。LLM が足した改行・箇条書きはそのまま残す。
 */

/** 対応づけの表の大きさの上限（文字数の積）。超えたら戻さない（選択の上限 6,000 文字どうしは収まる） */
const MAX_CELLS = 64_000_000
/** 行末に残す記号。改行はこの後ろに入れる（行をつなげるときに足された「、」「。」を行頭に送らない） */
const CLOSING = /[、。，．,.!?！？…」』）)\]】]/

interface Char {
  value: string
  /** 文の中の位置 */
  at: number
}

function visibleChars(text: string): Char[] {
  const out: Char[] = []
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text[i])) out.push({ value: text[i].toLowerCase(), at: i })
  }
  return out
}

/** a の各文字に対応する b の文字の番号（なければ -1）。最長共通部分列で決める */
function align(a: Char[], b: Char[]): Int32Array | null {
  const map = new Int32Array(a.length).fill(-1)
  let start = 0
  while (start < a.length && start < b.length && a[start].value === b[start].value) {
    map[start] = start
    start++
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1].value === b[endB - 1].value) map[--endA] = --endB
  const rows = endA - start
  const cols = endB - start
  if (!rows || !cols) return map
  if (rows * cols > MAX_CELLS) return null
  // 1 = 対応する / 2 = a を飛ばす / 3 = b を飛ばす
  const move = new Uint8Array(rows * cols)
  let below = new Uint16Array(cols + 1)
  let row = new Uint16Array(cols + 1)
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      if (a[start + i].value === b[start + j].value) {
        row[j] = below[j + 1] + 1
        move[i * cols + j] = 1
      } else if (below[j] >= row[j + 1]) {
        row[j] = below[j]
        move[i * cols + j] = 2
      } else {
        row[j] = row[j + 1]
        move[i * cols + j] = 3
      }
    }
    ;[below, row] = [row, below]
  }
  for (let i = 0, j = 0; i < rows && j < cols; ) {
    const step = move[i * cols + j]
    if (step === 1) map[start + i++] = start + j++
    else if (step === 2) i++
    else j++
  }
  return map
}

/** 改行の書き方（CRLF か LF）を元の文に合わせる */
function matchNewlineStyle(original: string, text: string): string {
  return original.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text
}

/** 元の文にあって整形後の文で消えた改行を戻す。前後の空白を除いた文どうしで呼ぶ */
export function restoreLineBreaks(original: string, formatted: string): string {
  const before = original.replace(/\r\n?/g, '\n')
  const after = formatted.replace(/\r\n?/g, '\n')
  if (!before.includes('\n')) return matchNewlineStyle(original, after)
  const a = visibleChars(before)
  const b = visibleChars(after)
  const map = align(a, b)
  if (!map) return matchNewlineStyle(original, after)

  /** 入れる位置と、入れる空白（元の改行と、次の行の字下げ） */
  const inserts: Array<{ from: number; to: number; text: string }> = []
  for (let i = 1; i < a.length; i++) {
    const gap = before.slice(a[i - 1].at + 1, a[i].at)
    const wanted = gap.split('\n').length - 1
    if (!wanted) continue
    let prev = i - 1
    while (prev >= 0 && map[prev] < 0) prev--
    let next = i
    while (next < a.length && map[next] < 0) next++
    // 片側に対応する文字がない（冒頭・末尾が書き換わった）所は、どこで分けるか決められない
    if (prev < 0 || next >= a.length) continue
    const left = b[map[prev]].at + 1
    const right = b[map[next]].at
    const between = after.slice(left, right)
    const have = between.split('\n').length - 1
    if (have >= wanted) continue
    if (have > 0) {
      // 空行が減った。今ある改行の後ろに足りない分を足す
      const at = left + between.indexOf('\n') + 1
      inserts.push({ from: at, to: at, text: '\n'.repeat(wanted - have) })
      continue
    }
    // 改行の前の文字が残っていればその直後（足された句読点は前の行に付ける）、なければ次の行の頭の直前で分ける
    let at = left
    if (prev === i - 1) while (at < right && CLOSING.test(after[at])) at++
    else at = right
    let from = at
    while (from > left && after[from - 1] === ' ') from--
    let to = at
    while (to < right && after[to] === ' ') to++
    inserts.push({ from, to, text: gap.slice(gap.indexOf('\n')) })
  }
  let out = ''
  let pos = 0
  for (const { from, to, text } of inserts) {
    if (from < pos) {
      // 同じ所に 2 つの改行が当たった（間の行が落ちた）。1 つにまとめる
      continue
    }
    out += after.slice(pos, from) + text
    pos = to
  }
  return matchNewlineStyle(original, out + after.slice(pos))
}
