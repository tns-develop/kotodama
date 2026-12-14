import type { MacPermissionKind, MacPermissionState, MacPermissionStatus } from '@shared/ipc'
import { Badge, SettingGroup, SettingRow } from './controls'

const PERMISSION_LABELS: Record<MacPermissionState, string> = {
  granted: '許可済み',
  denied: '拒否',
  notDetermined: '未設定',
  needsSetup: '要設定',
  unknown: '不明'
}

function PermissionBadge({ state }: { state: MacPermissionState }) {
  const tone = state === 'granted' ? 'ok' : state === 'denied' ? 'bad' : 'warn'
  return <Badge tone={tone}>{PERMISSION_LABELS[state]}</Badge>
}

/** サイドバーに注意の点を出すべき状態か */
export function permissionsNeedAttention(perms: MacPermissionStatus | null): boolean {
  if (!perms) return false
  return (
    perms.microphone !== 'granted' || perms.accessibility !== 'granted' || perms.restartRequired
  )
}

interface PermissionsPanelProps {
  perms: MacPermissionStatus | null
  onRequestMic: () => void
  onOpenPane: (kind: MacPermissionKind) => void
}

export function PermissionsPanel({ perms, onRequestMic, onOpenPane }: PermissionsPanelProps) {
  if (!perms) return <p className="setting-note">読み込み中…</p>

  return (
    <>
      <SettingGroup title="macOS の権限">
        <SettingRow
          as="div"
          label="マイク"
          badge={<PermissionBadge state={perms.microphone} />}
          description="音声の取得に必要"
        >
          <button type="button" className="btn" onClick={onRequestMic}>
            許可を要求
          </button>
          <button type="button" className="btn" onClick={() => onOpenPane('microphone')}>
            設定を開く
          </button>
        </SettingRow>
        <SettingRow
          as="div"
          label="アクセシビリティ"
          badge={<PermissionBadge state={perms.accessibility} />}
          description="貼り付けと Control ダブルタップに必要"
        >
          <button type="button" className="btn" onClick={() => onOpenPane('accessibility')}>
            設定を開く
          </button>
        </SettingRow>
        {perms.restartRequired && (
          <SettingRow
            as="div"
            label="反映"
            badge={<Badge tone="warn">再起動が必要</Badge>}
            description="アクセシビリティの変更を反映するには再起動してください"
          >
            <button type="button" className="btn" onClick={() => void window.api.relaunchApp()}>
              Kotodama を再起動
            </button>
          </SettingRow>
        )}
      </SettingGroup>

      <SettingGroup title="うまく動かないとき">
        <SettingRow
          as="div"
          label="権限の取り直し"
          description="許可がオンなのに効かないときに使います。許可を消し、再起動後に取り直します。"
        >
          <button
            type="button"
            className="btn"
            onClick={() => void window.api.resetMacPermissions()}
          >
            権限をリセット
          </button>
        </SettingRow>
      </SettingGroup>
    </>
  )
}
