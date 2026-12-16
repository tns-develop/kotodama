import { useCallback, useEffect, useState } from 'react'
import { AGENT_REPLY_SECONDS, type AgentBridgeStatus, type AppConfig } from '@shared/ipc'
import { Badge, SelectRow, SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

const REPLY_OPTIONS = AGENT_REPLY_SECONDS.map((sec) => ({ value: String(sec), label: `${sec} 秒` }))

interface AgentPanelProps extends ConfigPanelProps {
  /** 最後に保存した設定。窓口は保存したときに開く・閉じるので、状態は保存した内容と比べて出す */
  savedConfig: AppConfig
}

/** Claude Code の作業が終わったら知らせを受け、声で返事する（感動 B の試作） */
export function AgentPanel({ config, update, savedConfig }: AgentPanelProps) {
  const [status, setStatus] = useState<AgentBridgeStatus | null>(null)
  const [copied, setCopied] = useState(false)
  const isMac = window.api.platform === 'darwin'

  const refresh = useCallback(async () => {
    setStatus(await window.api.getAgentStatus())
  }, [])

  // 保存して窓口が開いた・閉じたら読み直す
  useEffect(() => {
    void refresh()
  }, [refresh, savedConfig.agentBridge])

  const copy = async (): Promise<void> => {
    setCopied(await window.api.copyAgentSnippet())
    setTimeout(() => setCopied(false), 2500)
  }

  const unsaved = config.agentBridge !== savedConfig.agentBridge
  const badge = !status ? undefined : status.running ? (
    <Badge tone="ok">受付中（127.0.0.1:{status.port}）</Badge>
  ) : status.error ? (
    <Badge tone="bad">開けません</Badge>
  ) : undefined

  return (
    <>
      <SettingGroup
        title="Claude Code の知らせに、声で返事する（試作）"
        note="Claude Code の作業が終わると、最後の返答の 1 文目を読み上げてピルに出します。返事を待つ間に録音すると、その返事で Claude Code が作業を続けます。返事しなければ、そのまま終わります。許可の確認には声で答えません。"
      >
        <SwitchRow
          label="知らせを受ける"
          description={
            unsaved
              ? '保存すると、窓口を開く・閉じるが反映されます。'
              : status?.error
                ? `${status.error}。ほかのアプリを閉じてから、もう一度保存してください。`
                : '手元の PC（127.0.0.1）からだけ、合言葉つきで受け付けます。'
          }
          checked={config.agentBridge}
          onChange={(v) => update('agentBridge', v)}
        />
        {isMac && (
          <SwitchRow
            label="知らせを読み上げる"
            description="macOS の日本語の声（Kyoko）で読みます。録音を始めると止まります。"
            checked={config.agentSpeak}
            disabled={!config.agentBridge}
            onChange={(v) => update('agentSpeak', v)}
          />
        )}
        <SelectRow
          label="返事を待つ時間"
          description="この間に録音を始めると、Claude Code への返事になります（貼りません）。"
          value={String(config.agentReplySeconds)}
          options={REPLY_OPTIONS}
          disabled={!config.agentBridge}
          onChange={(v) => update('agentReplySeconds', Number(v))}
        />
      </SettingGroup>

      <SettingGroup
        title="Claude Code のフックの設定"
        note="~/.claude/settings.json（またはプロジェクトの .claude/settings.local.json）の hooks に入れてください。合言葉は書き込まず、実行のたびに kotodama の合言葉のファイルから読みます。窓口が OFF のとき・kotodama が起動していないときは、何もせずに終わります。"
      >
        <SettingRow as="div" label="設定例" badge={badge} stacked>
          {status?.snippet ? (
            <pre className="agent-snippet">{status.snippet}</pre>
          ) : (
            <small className="setting-desc">読み込み中…</small>
          )}
          <button type="button" className="btn" disabled={!status?.snippet} onClick={() => void copy()}>
            {copied ? 'コピーしました' : 'コピー'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!status?.running}
            onClick={() => void window.api.testAgentBridge()}
          >
            試す
          </button>
        </SettingRow>
      </SettingGroup>
    </>
  )
}
