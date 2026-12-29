import { useState } from 'react'
import type { CorrectionLevel, CorrectionWait } from '@shared/ipc'
import { DEFAULT_SILENT_FORMAT_PROMPT, SILENT_FORMAT_PROMPT_MAX_CHARS } from '@shared/format'
import { CORRECTION_MODELS } from '@shared/models'
import { SelectRow, SettingGroup, SettingRow, SwitchRow } from './controls'
import { ProjectFilesGroup } from './ProjectFilesGroup'
import type { ConfigPanelProps } from './types'

const MODEL_OPTIONS = CORRECTION_MODELS.map((m) => ({ value: m.id as string, label: m.label }))

const LEVEL_OPTIONS: ReadonlyArray<{ value: CorrectionLevel; label: string }> = [
  { value: 'notation', label: '表記だけ' },
  { value: 'fillers', label: 'フィラー除去' },
  { value: 'rewrite', label: '文を整える' }
]

/** 選んでいる強さの説明と例だけを出す */
const LEVEL_DESCRIPTIONS: Record<CorrectionLevel, string> = {
  notation: '漢字・句読点・用語の表記だけを直します。「えーと」などのフィラーや言い直しは残ります。',
  fillers:
    '「えーと」「なんだろう」などを消します。言い回しと言い直しは残します。例:「えーと、明日の、なんだろう、レビューは 2 時、いや 3 時からで」→「明日のレビューは 2 時、いや 3 時からで」',
  rewrite:
    '言い直しは最後の内容だけを残し、読みやすい文にします。例:「えーと、明日の、なんだろう、レビューは 2 時、いや 3 時からで」→「明日のレビューは 3 時からです」。間を空けた前後をまたぐ言い直しは直りません。'
}

const WAIT_OPTIONS: ReadonlyArray<{ value: CorrectionWait; label: string }> = [
  { value: 'quality', label: '品質優先（終わるまで待つ）' },
  { value: 'fast', label: '速さ優先（最大約1秒待つ）' }
]

/** 選んでいる待ち方の説明だけを出す */
const WAIT_DESCRIPTIONS: Record<CorrectionWait, string> = {
  quality: '停止から貼り付けまで、通常2秒前後かかります。',
  fast: '2秒弱で貼り付けます。間に合わなかった部分は補正なしになります。'
}

/** main 側の CUSTOM_PROMPT_MAX_CHARS と揃える（main でも同じ長さで切る） */
const CUSTOM_PROMPT_MAX_CHARS = 2000

/** 「貼ったあとに、声で直す」の説明。始め方が OS と Control ダブルタップの設定で変わる */
function voiceFixDescription(platform: string, doubleControl: boolean): string {
  const example = '（例:「やっぱり 4 時」「もっと短く」）'
  if (platform !== 'darwin') {
    return `「ホットキー」で決めたキーを押すと、直前に貼った文を直す録音になります${example}。直した文はクリップボードに入れます（Windows では置き換えません）。追加課金があります。`
  }
  const start = doubleControl
    ? `声で入力して貼ったあと、ほかのキーやクリックをする前に Control を 1 回押すと、今貼った文を直す録音になります${example}。「ホットキー」で決めたキーでも始められます。`
    : `「ホットキー」で決めたキーを押すと、直前に貼った文を直す録音になります${example}。Control ダブルタップを ON にすると、貼った直後の Control 1 回でも始められます。`
  return `${start}取り消し（⌘Z）を送ってから、直した文を貼ります。貼ったあとに別の操作をしたときとターミナルでは、置き換えずにクリップボードに入れます。追加課金があります。`
}

/** 何も話さずに止めたときの指示。設定の空文字は「初期値を使う」なので、初期値の文を入れて見せる */
function SilentFormatPromptRow({ config, update, disabled }: ConfigPanelProps & { disabled: boolean }) {
  /** 書き直すために全部消したところ。欄を離れるまでは、初期値の文を入れ直さない */
  const [cleared, setCleared] = useState(false)
  const isDefault = !config.silentFormatPrompt
  const value = config.silentFormatPrompt || (cleared ? '' : DEFAULT_SILENT_FORMAT_PROMPT)
  return (
    <SettingRow
      as="div"
      label="何も話さずに止めたときの指示"
      description="自由に書き換えられます（例:「英語に翻訳する」「3 行に要約する」）。空にすると初期値に戻ります。"
      stacked
      disabled={disabled}
    >
      <textarea
        className="textarea--full"
        aria-label="何も話さずに止めたときの指示"
        value={value}
        rows={9}
        maxLength={SILENT_FORMAT_PROMPT_MAX_CHARS}
        disabled={disabled}
        onChange={(e) => {
          const next = e.target.value
          setCleared(next === '')
          update('silentFormatPrompt', next === DEFAULT_SILENT_FORMAT_PROMPT ? '' : next)
        }}
        onBlur={() => setCleared(false)}
      />
      <button
        type="button"
        className="btn btn--small"
        disabled={disabled || (isDefault && !cleared)}
        onClick={() => {
          setCleared(false)
          update('silentFormatPrompt', '')
        }}
      >
        初期値に戻す
      </button>
    </SettingRow>
  )
}

export function CorrectionPanel({ config, update }: ConfigPanelProps) {
  /** 整える相手（選択した文・直前に貼った文）を扱う設定が両方 OFF */
  const noFormatTarget = !config.voiceEditEnabled && !config.voiceFix
  return (
    <>
      <SettingGroup title="文脈補正">
        <SwitchRow
          label="漢字変換を LLM で文脈補正する"
          description="追加課金があります。"
          checked={config.llmCorrection}
          onChange={(v) => update('llmCorrection', v)}
        />
        <SelectRow
          label="整える強さ"
          description={LEVEL_DESCRIPTIONS[config.correctionLevel]}
          value={config.correctionLevel}
          options={LEVEL_OPTIONS}
          disabled={!config.llmCorrection}
          onChange={(v) => update('correctionLevel', v)}
        />
        <SelectRow
          label="補正の待ち方"
          description={WAIT_DESCRIPTIONS[config.correctionWait]}
          value={config.correctionWait}
          options={WAIT_OPTIONS}
          disabled={!config.llmCorrection}
          onChange={(v) => update('correctionWait', v)}
        />
        <SwitchRow
          label="短い発話は補正を待たずに貼る"
          description="「了解です」のような短い区切り（15 文字以下で、カタカナ・英字・数字を含まないもの）は、停止後に補正を待たず、辞書の置換だけで貼ります。補正が先に終わっていれば補正後の文を使います。"
          checked={config.quickShortSegments}
          disabled={!config.llmCorrection}
          onChange={(v) => update('quickShortSegments', v)}
        />
      </SettingGroup>

      {/* 前面のアプリとウィンドウ名を取れるのは macOS だけ */}
      {window.api.platform === 'darwin' && <ProjectFilesGroup config={config} update={update} />}

      <SettingGroup title="音声編集">
        <SwitchRow
          label="選択したテキストを、話した指示で書き換える"
          description="テキストを選択してから録音すると働きます。「箇条書きにして」のほか、「AI への指示にして」と話すと、目的・背景・やること・条件に組み直します。追加課金があります。選択の有無を確認するため、通常の音声入力の開始が僅かに遅くなります。"
          checked={config.voiceEditEnabled}
          onChange={(v) => update('voiceEditEnabled', v)}
        />
        <SwitchRow
          label="貼ったあとに、声で直す（試作）"
          description={voiceFixDescription(window.api.platform, config.doubleControl)}
          checked={config.voiceFix}
          onChange={(v) => update('voiceFix', v)}
        />
        <SwitchRow
          label="何も話さずに止めたら、文を整える"
          description="テキストを選択して（または貼った直後に）録音を始め、何も話さずに止めると、下の指示で整えます。やめるときは Esc を押します。元の文は履歴に残ります。追加課金があります。"
          checked={config.formatOnSilence}
          disabled={noFormatTarget}
          onChange={(v) => update('formatOnSilence', v)}
        />
        <SwitchRow
          label="選択した文が英語なら、日本語に訳す"
          description="整える代わりに日本語に訳し、訳文を小さなウィンドウに出します。元の文は書き換えません。訳文はクリップボードにも入るので、選択したまま貼り付けると置き換わります。英語の文も整えたいときは OFF にします。"
          checked={config.translateEnglish}
          disabled={!config.voiceEditEnabled || !config.formatOnSilence}
          onChange={(v) => update('translateEnglish', v)}
        />
        <SilentFormatPromptRow
          config={config}
          update={update}
          disabled={noFormatTarget || !config.formatOnSilence}
        />
      </SettingGroup>

      <SettingGroup title="文脈補正と音声編集の共通設定">
        <SelectRow
          label="モデル"
          value={config.correctionModel}
          options={MODEL_OPTIONS}
          onChange={(v) => update('correctionModel', v)}
        />
        <SwitchRow
          label="Priority 処理を使う"
          description="応答が速くなりますが、料金が上がります。品質優先では貼り付けまでの待ち時間が短くなります。"
          checked={config.llmPriority}
          onChange={(v) => update('llmPriority', v)}
        />
        <SettingRow
          label="用語・表記ルール（任意）"
          description="技術用語は空欄でも優先されます。決まった語の表記は「辞書」で登録すると、AI 補正が間に合わなかったときも直ります。"
          stacked
        >
          <textarea
            value={config.correctionCustomPrompt}
            rows={4}
            maxLength={CUSTOM_PROMPT_MAX_CHARS}
            placeholder={'例:\n英字の前後に空白を入れない\n箇条書きの行末に句点を付けない'}
            onChange={(e) => update('correctionCustomPrompt', e.target.value)}
          />
        </SettingRow>
      </SettingGroup>
    </>
  )
}
