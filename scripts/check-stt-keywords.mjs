#!/usr/bin/env node
/**
 * 文字起こしのヒント（keywords）に何語まで渡せるかを、Realtime API に session.update だけを送って調べる。
 * 音声は送らない。
 *
 *   OPENAI_API_KEY=sk-... npm run check:keywords
 *   OPENAI_API_KEY=sk-... npm run check:keywords -- --counts 10,100,300 --model gpt-live-transcribe
 *
 * - キーは環境変数 OPENAI_API_KEY からだけ読む（アプリに保存したキーは暗号化されているので読まない）。キーは表示しない
 * - 接続と session.update は src/main/realtime.ts と同じ形（URL・languages・delay・turn_detection）
 * - ケースごとに新しく接続し、順に 1 つずつ実行する
 * - 拒否されたら、ソケットが開いたままか、keywords なしの session.update が通るかも見る
 *   （realtime.ts は拒否されたら keywords を外してやり直す。開いたままなら送り直し、閉じられたら張り直す）
 *
 * 結果の使い方: 辞書の上限（100 語）以下で拒否・切り詰めがあれば、src/shared/models.ts の STT_KEYWORDS_MAX を下げる。
 */
import WebSocket from 'ws'

const REALTIME_URL = 'wss://api.openai.com/v1/realtime?intent=transcription'
/** 辞書の上限（src/shared/dictionary.ts の DICTIONARY_MAX_ENTRIES と TERM_MAX_CHARS） */
const DICTIONARY_MAX_ENTRIES = 100
const TERM_MAX_CHARS = 40
/** 拒否のあと、ソケットが閉じられるかを見るために待つ時間 */
const CLOSE_WATCH_MS = 1000
/** ケースの間に空ける時間（続けて接続しすぎないように） */
const CASE_GAP_MS = 300

function usage() {
  console.log(`使い方: OPENAI_API_KEY=sk-... npm run check:keywords [-- オプション]

オプション:
  --counts 10,50,100,200,500,1000  英字の語を何語ずつ送るか（既定: 10,50,100,200,500,1000）
  --model gpt-live-transcribe      音声入力モデル（既定: gpt-live-transcribe）
  --timeout 10000                  1 ケースの応答を待つ上限（ms）`)
}

function parseArgs(argv) {
  const opts = { counts: [10, 50, 100, 200, 500, 1000], model: 'gpt-live-transcribe', timeoutMs: 10000 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (arg === '--help' || arg === '-h') {
      usage()
      process.exit(0)
    } else if (arg === '--counts' && value) {
      opts.counts = value.split(',').map((n) => Number.parseInt(n.trim(), 10))
      if (opts.counts.some((n) => !Number.isInteger(n) || n < 1)) throw new Error(`--counts が正しくありません: ${value}`)
      i++
    } else if (arg === '--model' && value) {
      opts.model = value
      i++
    } else if (arg === '--timeout' && value) {
      opts.timeoutMs = Number.parseInt(value, 10)
      if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000) throw new Error(`--timeout が正しくありません: ${value}`)
      i++
    } else {
      throw new Error(`知らないオプションです: ${arg}`)
    }
  }
  return opts
}

/** 辞書の 1 語の上限（40 文字）いっぱいの英字の語。語ごとに違う文字列にする */
function asciiWord(index) {
  const head = `kotodama-term-${String(index).padStart(4, '0')}-`
  return head.padEnd(TERM_MAX_CHARS, 'x')
}

function japaneseWord(index) {
  return `社内用語サンプル${String(index).padStart(3, '0')}`
}

/** src/shared/models.ts の sttLanguageFields と同じ */
function languageFields(model) {
  return model === 'gpt-realtime-whisper' ? { language: 'ja' } : { languages: ['ja'] }
}

function sessionUpdate(model, keywords) {
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription: {
            model,
            ...languageFields(model),
            ...(keywords.length ? { keywords } : {}),
            delay: 'minimal'
          },
          turn_detection: null
        }
      }
    }
  }
}

function echoedKeywords(evt) {
  const keywords = evt.session?.audio?.input?.transcription?.keywords
  return Array.isArray(keywords) ? keywords.length : 0
}

/**
 * 1 ケース。結果:
 * - outcome: ok（通った）/ rejected（エラーが返った）/ closed（応答なしで閉じられた）/ http-error / socket-error / timeout
 * - echoed: 通ったとき、session.updated に載っていた keywords の数（送った数より少なければ黙って切られている）
 * - openAfterError: 拒否のあと、ソケットが開いたままだったか
 * - retry: 開いたままだったとき、keywords なしの session.update が通ったか
 */
function runCase(apiKey, model, keywords, timeoutMs) {
  return new Promise((resolve) => {
    const result = {
      sent: keywords.length,
      outcome: 'timeout',
      echoed: null,
      error: null,
      openAfterError: null,
      retry: null,
      close: null
    }
    let phase = 'first'
    let done = false
    let timer = null
    const ws = new WebSocket(REALTIME_URL, { headers: { Authorization: `Bearer ${apiKey}` } })

    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        /* noop */
      }
      resolve(result)
    }
    const waitUpTo = (ms, onTimeout) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        onTimeout()
        finish()
      }, ms)
    }

    waitUpTo(timeoutMs, () => {})

    ws.on('open', () => ws.send(JSON.stringify(sessionUpdate(model, keywords))))

    ws.on('message', (raw) => {
      let evt
      try {
        evt = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (evt.type === 'session.updated') {
        if (phase === 'first') {
          result.outcome = 'ok'
          result.echoed = echoedKeywords(evt)
          finish()
        } else if (phase === 'retry') {
          result.retry = 'ok'
          finish()
        }
      } else if (evt.type === 'error') {
        const error = { code: evt.error?.code ?? '', param: evt.error?.param ?? '', message: evt.error?.message ?? '' }
        if (phase === 'first') {
          result.outcome = 'rejected'
          result.error = error
          phase = 'watch-close'
          // 拒否と一緒にソケットが閉じられるかを見る。開いたままなら keywords なしで送り直す
          waitUpTo(CLOSE_WATCH_MS + 100, () => {})
          setTimeout(() => {
            if (done) return
            result.openAfterError = ws.readyState === WebSocket.OPEN
            if (!result.openAfterError) return finish()
            phase = 'retry'
            ws.send(JSON.stringify(sessionUpdate(model, [])))
            waitUpTo(timeoutMs, () => {
              result.retry = 'timeout'
            })
          }, CLOSE_WATCH_MS)
        } else if (phase === 'retry') {
          result.retry = `rejected: ${error.message}`
          finish()
        }
      }
    })

    ws.on('unexpected-response', (_req, res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        let detail = Buffer.concat(chunks).toString('utf8')
        try {
          detail = JSON.parse(detail).error?.message ?? detail
        } catch {
          /* 素のテキストのまま */
        }
        result.outcome = 'http-error'
        result.error = { code: String(res.statusCode), param: '', message: detail }
        finish()
      })
    })

    ws.on('error', (err) => {
      if (done) return
      if (result.outcome === 'timeout') {
        result.outcome = 'socket-error'
        result.error = { code: '', param: '', message: err.message }
      }
      finish()
    })

    ws.on('close', (code, reason) => {
      if (done) return
      result.close = `${code}${reason?.length ? ` ${reason.toString()}` : ''}`
      if (phase === 'first') {
        result.outcome = 'closed'
        finish()
      } else if (phase === 'retry') {
        result.retry = 'closed'
        finish()
      }
      // watch-close 中は setTimeout が readyState を見て終える
    })
  })
}

function describe(result) {
  const parts = [result.outcome]
  if (result.echoed !== null) {
    parts.push(result.echoed === result.sent ? `応答 ${result.echoed} 語` : `応答 ${result.echoed} 語（送った数と違う）`)
  }
  if (result.error) {
    parts.push([result.error.code, result.error.param, result.error.message].filter(Boolean).join(' / '))
  }
  if (result.openAfterError !== null) parts.push(result.openAfterError ? '拒否後も開いたまま' : '拒否後に閉じられた')
  if (result.retry !== null) parts.push(`keywords なしで送り直し: ${result.retry}`)
  if (result.close) parts.push(`close ${result.close}`)
  return parts.join(' | ')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(err.message)
    usage()
    process.exit(1)
  }
  const apiKey = process.env.OPENAI_API_KEY?.trim()
  if (!apiKey) {
    console.error('環境変数 OPENAI_API_KEY がありません。')
    usage()
    process.exit(1)
  }

  const cases = [
    { name: '基準（1 語）', keywords: ['kube'], baseline: true },
    ...opts.counts.map((n) => ({
      name: `英字 ${TERM_MAX_CHARS} 文字 × ${n}`,
      keywords: Array.from({ length: n }, (_, i) => asciiWord(i)),
      count: n
    })),
    { name: '日本語 × 100', keywords: Array.from({ length: 100 }, (_, i) => japaneseWord(i)) },
    // 拒否されることが分かっている語。エラーの形と、拒否のあとのやり直しを確かめる
    { name: '「<b>」を含む 1 語', keywords: ['<b>'] }
  ]

  console.log(`model=${opts.model}。音声は送りません（文字起こしの料金はかからない見込み。未確認）\n`)
  const rows = []
  for (const c of cases) {
    const result = await runCase(apiKey, opts.model, c.keywords, opts.timeoutMs)
    rows.push({ ...c, result })
    console.log(`${c.name}: ${describe(result)}`)
    if (c.baseline && result.outcome !== 'ok') {
      console.error('\n基準のケースが通らないので止めます（API キー・残高・モデル名を確かめてください）')
      process.exit(2)
    }
    await sleep(CASE_GAP_MS)
  }

  // 英字のケースで、通らなかった・切られた最小の語数を探す。
  // 基準のケースの応答に keywords が載っていなければ、切り詰めは判断できないので「通ったか」だけで見る
  const echoes = rows[0].result.echoed > 0
  const accepted = (r) => r.result.outcome === 'ok' && (!echoes || r.result.echoed === r.result.sent)
  const counted = rows.filter((r) => r.count !== undefined).sort((a, b) => a.count - b.count)
  const failed = counted.find((r) => !accepted(r))
  const passed = counted.filter(accepted)
  const maxPassed = passed.length ? passed[passed.length - 1].count : null
  const failedLabel = failed
    ? failed.result.outcome === 'ok'
      ? `${failed.count} 語（通ったが、応答は ${failed.result.echoed} 語に切られた）`
      : `${failed.count} 語（${failed.result.outcome}）`
    : '試した範囲ではなし'
  // 黙って切られたなら応答の語数、拒否されたなら通った最大を、上限の目安にする
  const suggested = failed?.result.outcome === 'ok' ? failed.result.echoed : maxPassed

  console.log('\n## まとめ')
  if (!echoes) console.log('- 応答に keywords が載らないため、黙って切られたかは分かりません')
  console.log(`- 通った最大: ${maxPassed ?? 'なし'} 語`)
  console.log(`- 通らない・切られた最小: ${failedLabel}`)
  if (failed && failed.count <= DICTIONARY_MAX_ENTRIES) {
    console.log(
      `- 辞書の上限（${DICTIONARY_MAX_ENTRIES} 語）以下で通りません。src/shared/models.ts の STT_KEYWORDS_MAX を ${suggested ?? '小さい値'} 以下に下げてください`
    )
  } else {
    console.log(`- 辞書の上限（${DICTIONARY_MAX_ENTRIES} 語）までは送れます。STT_KEYWORDS_MAX はそのままでよい`)
  }
  if (failed && maxPassed !== null && failed.count - maxPassed > 4) {
    const step = (failed.count - maxPassed) / 5
    const between = [1, 2, 3, 4].map((i) => Math.round(maxPassed + step * i))
    console.log(`- 間を詳しく見るには: npm run check:keywords -- --counts ${between.join(',')}`)
  }
  const rejectCase = rows.find((r) => r.keywords[0] === '<b>')?.result
  if (rejectCase?.outcome === 'rejected') {
    console.log(
      rejectCase.openAfterError
        ? `- 拒否のあともソケットは開いたまま。keywords なしの送り直し: ${rejectCase.retry}`
        : '- 拒否と一緒にソケットが閉じられる（realtime.ts は張り直しでやり直す）'
    )
  } else if (rejectCase) {
    console.log(`- 「<b>」が拒否されませんでした（${rejectCase.outcome}）。辞書の検査を緩められるかもしれません`)
  }
}

void main()
