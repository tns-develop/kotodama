import type { CorrectionLevel, CorrectionWait } from '@shared/ipc'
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

export function CorrectionPanel({ config, update }: ConfigPanelProps) {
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
      </SettingGroup>

      {/* 前面のアプリとウィンドウ名を取れるのは macOS だけ */}
      {window.api.platform === 'darwin' && <ProjectFilesGroup config={config} update={update} />}

      <SettingGroup title="音声編集">
        <SwitchRow
          label="選択したテキストを、話した指示で書き換える"
          description="テキストを選択してから録音すると働きます。追加課金があります。選択の有無を確認するため、通常の音声入力の開始が僅かに遅くなります。"
          checked={config.voiceEditEnabled}
          onChange={(v) => update('voiceEditEnabled', v)}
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
