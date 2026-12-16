/**
 * ログイン時に起動する（補強 11）。
 *
 * - OS に登録するのは配布ビルド（app.isPackaged）の macOS と Windows だけ。開発中（npm run dev）に登録すると
 *   Electron 本体がログイン項目に入ってしまうので、登録しない
 * - 読むときは OS 側の状態を返す。システム設定の「ログイン項目」で外されたら、設定画面でも OFF に見える
 * - macOS 13 以降は、初回にシステム設定での許可を求められることがある（needsApproval）
 */
import { app } from 'electron'
import type { LoginItemState } from '@shared/ipc'

export function isLoginItemSupported(): boolean {
  return app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32')
}

export function getLoginItemState(): LoginItemState {
  if (!isLoginItemSupported()) return { supported: false, enabled: false, needsApproval: false }
  try {
    const settings = app.getLoginItemSettings() as Electron.LoginItemSettings & { status?: string }
    return {
      supported: true,
      enabled: settings.openAtLogin,
      needsApproval: settings.status === 'requires-approval'
    }
  } catch (err) {
    console.warn('[kotodama] login item: could not read:', err instanceof Error ? err.message : err)
    return { supported: true, enabled: false, needsApproval: false }
  }
}

/** OS に登録する・外す。できなかったら理由を返す。対応していない環境では何もしない（null） */
export function applyLoginItem(openAtLogin: boolean): string | null {
  if (!isLoginItemSupported()) return null
  try {
    app.setLoginItemSettings({ openAtLogin })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[kotodama] login item: could not change:', message)
    return 'ログイン時の起動を登録できませんでした'
  }
  const state = getLoginItemState()
  if (state.enabled !== openAtLogin && !(openAtLogin && state.needsApproval)) {
    console.warn(`[kotodama] login item: requested ${openAtLogin}, but the OS reports ${state.enabled}`)
    return openAtLogin ? 'ログイン時の起動を登録できませんでした' : 'ログイン時の起動を外せませんでした'
  }
  console.log(`[kotodama] login item: openAtLogin=${openAtLogin}${state.needsApproval ? ' (needs approval)' : ''}`)
  return null
}
