import { useEffect, useState } from 'react'
import {
  PROJECT_FOLDERS_MAX,
  folderName,
  type ProjectFolderStatus
} from '@shared/project'
import { SettingGroup, SettingRow, SwitchRow } from './controls'
import type { ConfigPanelProps } from './types'

/** フォルダごとの状態の説明 */
function statusText(status: ProjectFolderStatus | undefined): string {
  if (!status) return '確認中…'
  if (!status.ok) return `使えません: ${status.error}`
  if (status.total > status.files) {
    return `ファイル ${status.files} 件を渡します（${status.total} 件のうち、作業中・最近変更したもの）。`
  }
  return `ファイル ${status.files} 件を渡します。`
}

/**
 * プロジェクトのフォルダ（感動 D の最小の実装）。前面の VS Code 系エディタで開いているプロジェクトの
 * ファイル名を AI 補正に渡す。フォルダの追加・削除も、ほかの設定と同じく「保存」で反映する
 */
export function ProjectFilesGroup({ config, update }: ConfigPanelProps) {
  const folders = config.projectFolders
  const [statuses, setStatuses] = useState<Record<string, ProjectFolderStatus>>({})
  const [error, setError] = useState<string | null>(null)

  // 登録を変えるたびに、フォルダの状態（ファイルの数か、使えない理由）を取り直す
  useEffect(() => {
    let cancelled = false
    void Promise.all(
      folders.map(async (folder) => [folder, await window.api.inspectProjectFolder(folder)] as const)
    ).then((entries) => {
      if (!cancelled) setStatuses(Object.fromEntries(entries))
    })
    return () => {
      cancelled = true
    }
  }, [folders])

  const addFolder = async (): Promise<void> => {
    setError(null)
    if (folders.length >= PROJECT_FOLDERS_MAX) {
      setError(`登録できるのは ${PROJECT_FOLDERS_MAX} 個までです`)
      return
    }
    const folder = await window.api.pickProjectFolder()
    if (!folder) return
    if (folders.includes(folder)) {
      setError('このフォルダはもう登録されています')
      return
    }
    update('projectFolders', [...folders, folder])
  }

  const remove = (folder: string): void => {
    setError(null)
    update(
      'projectFolders',
      folders.filter((f) => f !== folder)
    )
  }

  return (
    <SettingGroup
      title="プロジェクトのファイル名（試作）"
      note={`VS Code・Cursor・Windsurf が前面にあり、ウィンドウ名にフォルダ名が出ているときだけ、そのフォルダのファイル名を AI 補正に渡します。「レコーディングのティーエス」と話すと「@src/main/recording.ts」のように書けます。登録が 1 つだけなら、ウィンドウ名を読めなくても使います。git で管理しているフォルダだけで、AI 補正が OFF のときは働きません。${config.llmCorrection ? '' : '（いまは AI 補正が OFF です）'}`}
    >
      {folders.length === 0 ? (
        <div className="setting-row">
          <span className="setting-desc">まだ登録したフォルダはありません。</span>
        </div>
      ) : (
        folders.map((folder) => {
          const name = folderName(folder)
          const sameName = folders.some((f) => f !== folder && folderName(f) === name)
          const warning = sameName
            ? ' 同じ名前のフォルダがほかにもあるため、ウィンドウ名で見分けられず使われません。'
            : ''
          return (
            <SettingRow
              key={folder}
              as="div"
              label={
                <>
                  <span className="dict-term">{name}</span>
                  <span className="dict-misspellings">{folder}</span>
                </>
              }
              description={`${statusText(statuses[folder])}${warning}`}
            >
              <button type="button" className="btn btn--small" onClick={() => remove(folder)}>
                削除
              </button>
            </SettingRow>
          )
        })
      )}
      <div className="setting-row setting-row--actions">
        <p className="form-error" role="alert">
          {error}
        </p>
        <button type="button" className="btn" onClick={() => void addFolder()}>
          フォルダを追加…
        </button>
      </div>
      <SwitchRow
        label="ファイル名を @ 付きで書く"
        description="Claude Code のファイル参照の形（@src/main/recording.ts）で書きます。OFF ならパスだけ（src/main/recording.ts）です。"
        checked={config.projectFileMentions}
        onChange={(v) => update('projectFileMentions', v)}
      />
    </SettingGroup>
  )
}
