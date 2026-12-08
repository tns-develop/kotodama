/**
 * アプリ側の無音検出。gpt-live-transcribe はサーバーの turn_detection を受け付けない
 * （"Turn detection is not supported for this transcription model."）ため、
 * main に届く PCM の音量から「発話のあとの無音」を見つけて区間の区切りを判断する。
 *
 * 入力は getUserMedia の AGC・雑音抑制が効いた PCM16(24kHz, mono) を前提にしている。
 */

const SAMPLE_RATE = 24000

/** これ以上の RMS（振幅を 0〜1 に正規化）を発話とみなす。約 -40 dBFS */
const SPEECH_RMS = 0.01
/** 区間として区切る発話の最短合計時間。キーボード音などの短い雑音だけでは区切らない */
const MIN_SEGMENT_SPEECH_MS = 300
/** 発話のあと、この長さ無音が続いたら区間を確定する。短いと文の途中で切れて文脈が失われる */
const SEGMENT_SILENCE_MS = 600
/** 停止時に「未確定の発話あり」とみなす最短時間（「はい」など短い返事は拾う） */
const STOP_MIN_SPEECH_MS = 100

/** 音量ヒストグラムの下限（dBFS）。1 dB 刻みで下限〜0 dBFS を数える */
const HIST_MIN_DB = -100

/** 閾値調整用の統計（latency.jsonl に記録する）。dB はチャンク（約 5ms）ごとの RMS の分布 */
export interface VadStats {
  /** 無音検出で自動的に区切った回数 */
  autoCommits: number
  /** 下位 10%（話していない時間の音量 ≒ 雑音レベル） */
  noiseDb: number
  /** 中央値 */
  medianDb: number
  /** 上位 10%（発話の音量） */
  speechDb: number
  /** 発話と発話の間の無音の最長（現在の閾値で判定したもの） */
  maxPauseMs: number
  /** 発話と判定したチャンクの割合（%） */
  speechRatio: number
  /** 発話とみなす閾値（dBFS） */
  thresholdDb: number
}

export class SilenceSegmenter {
  /** 最後の区切り以降の発話の合計時間 */
  private speechMs = 0
  /** 直近の連続した無音の長さ */
  private silenceRunMs = 0

  // ここから下はセッション全体の統計（reset() では消さない）
  private readonly hist = new Uint32Array(-HIST_MIN_DB + 1)
  private chunks = 0
  private speechChunks = 0
  private heardSpeech = false
  /** 直近の連続した無音の長さ。silenceRunMs と違い区切り（reset）をまたいで数える */
  private pauseRunMs = 0
  private maxPauseMs = 0
  private autoCommits = 0

  /** 最後の区切り以降に発話があるか（停止時に commit が必要かの判定用） */
  get hasSpeech(): boolean {
    return this.speechMs >= STOP_MIN_SPEECH_MS
  }

  /** 発話が続いている時間（ログ用） */
  get speechDurationMs(): number {
    return Math.round(this.speechMs)
  }

  /**
   * PCM16 チャンクを解析する。区間を確定すべきタイミングなら true を返す。
   * true を返しても内部状態は変えない。commit を送ったら reset() を呼ぶこと。
   */
  push(pcm: Buffer): boolean {
    const samples = pcm.length >> 1
    if (samples === 0) return false
    let sumSq = 0
    // Buffer は byteOffset が奇数のことがあるので Int16Array ではなく readInt16LE で読む
    for (let i = 0; i < samples; i++) {
      const s = pcm.readInt16LE(i * 2) / 32768
      sumSq += s * s
    }
    const rms = Math.sqrt(sumSq / samples)
    const ms = (samples / SAMPLE_RATE) * 1000
    this.record(rms)
    if (rms >= SPEECH_RMS) {
      // 発話の再開で、直前の無音を「発話の間の無音」として記録する（話し始める前の無音は除く）
      if (this.heardSpeech) this.maxPauseMs = Math.max(this.maxPauseMs, this.pauseRunMs)
      this.heardSpeech = true
      this.pauseRunMs = 0
      this.speechChunks++
      this.speechMs += ms
      this.silenceRunMs = 0
    } else {
      this.silenceRunMs += ms
      this.pauseRunMs += ms
    }
    return this.speechMs >= MIN_SEGMENT_SPEECH_MS && this.silenceRunMs >= SEGMENT_SILENCE_MS
  }

  /** commit を送ったときに呼ぶ。次の区間の計測を始める */
  reset(): void {
    this.speechMs = 0
    this.silenceRunMs = 0
  }

  /** push() が true を返して区間を区切ったときに呼ぶ（統計用） */
  countAutoCommit(): void {
    this.autoCommits++
  }

  stats(): VadStats {
    return {
      autoCommits: this.autoCommits,
      noiseDb: this.percentileDb(0.1),
      medianDb: this.percentileDb(0.5),
      speechDb: this.percentileDb(0.9),
      maxPauseMs: Math.round(this.maxPauseMs),
      speechRatio: this.chunks ? Math.round((this.speechChunks / this.chunks) * 100) : 0,
      thresholdDb: Math.round(20 * Math.log10(SPEECH_RMS))
    }
  }

  private record(rms: number): void {
    const db = rms > 0 ? 20 * Math.log10(rms) : HIST_MIN_DB
    const bin = Math.min(this.hist.length - 1, Math.max(0, Math.round(db) - HIST_MIN_DB))
    this.hist[bin]++
    this.chunks++
  }

  private percentileDb(q: number): number {
    if (!this.chunks) return HIST_MIN_DB
    const target = q * this.chunks
    let seen = 0
    for (let bin = 0; bin < this.hist.length; bin++) {
      seen += this.hist[bin]
      if (seen >= target) return bin + HIST_MIN_DB
    }
    return 0
  }
}
