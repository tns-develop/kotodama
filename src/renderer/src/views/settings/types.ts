import type { AppConfig } from '@shared/ipc'

/** config の 1 項目を書き換える（保存ボタンを押すまでは画面内だけの変更） */
export type UpdateConfig = <K extends keyof AppConfig>(key: K, value: AppConfig[K]) => void

/** config を編集するパネルの共通 props */
export interface ConfigPanelProps {
  config: AppConfig
  update: UpdateConfig
}
