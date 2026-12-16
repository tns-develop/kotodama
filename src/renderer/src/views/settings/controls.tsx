import type { ReactNode } from 'react'

/** 関連する設定行をまとめる角丸カード */
export function SettingGroup({
  title,
  note,
  children
}: {
  title?: string
  note?: string
  children: ReactNode
}) {
  return (
    <section className="setting-group">
      {title && <h2>{title}</h2>}
      <div className="setting-card">{children}</div>
      {note && <p className="setting-note">{note}</p>}
    </section>
  )
}

/**
 * 1 行分の設定。左にラベル、右に操作部品、説明はその下に全幅で出す。
 * stacked は操作部品もラベルの下に全幅で置く（長い入力欄用）。
 * 操作部品が複数ある行は、ラベルのクリック先が曖昧になるので as="div" にする。
 */
export function SettingRow({
  label,
  badge,
  description,
  stacked = false,
  disabled = false,
  active = false,
  as: Tag = 'label',
  children
}: {
  label: ReactNode
  badge?: ReactNode
  description?: ReactNode
  stacked?: boolean
  disabled?: boolean
  /** 編集中の行など、いま操作している行を目立たせる */
  active?: boolean
  as?: 'label' | 'div'
  children: ReactNode
}) {
  const className = [
    'setting-row',
    stacked && 'setting-row--stacked',
    disabled && 'setting-row--disabled',
    active && 'setting-row--active'
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <Tag className={className}>
      <span className="setting-label">
        {label}
        {badge}
      </span>
      <span className="setting-control">{children}</span>
      {description && <small className="setting-desc">{description}</small>}
    </Tag>
  )
}

/** ON/OFF の行。行全体のどこを押しても切り替わる */
export function SwitchRow({
  label,
  description,
  checked,
  disabled = false,
  onChange
}: {
  label: ReactNode
  description?: ReactNode
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className={`setting-row setting-row--switch${disabled ? ' setting-row--disabled' : ''}`}>
      <span className="setting-label">{label}</span>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {description && <small className="setting-desc">{description}</small>}
    </label>
  )
}

/** 選択肢の行 */
export function SelectRow<T extends string>({
  label,
  description,
  value,
  options,
  disabled,
  onChange
}: {
  label: ReactNode
  description?: ReactNode
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <SettingRow label={label} description={description} disabled={disabled}>
      <span className="select">
        <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5 6.5 8 3.5l3 3M5 9.5l3 3 3-3" />
        </svg>
      </span>
    </SettingRow>
  )
}

/** 状態を示す小さな札 */
export function Badge({ tone, children }: { tone: 'ok' | 'warn' | 'bad'; children: ReactNode }) {
  return <span className={`badge badge--${tone}`}>{children}</span>
}

/** サイドバーのアイコン。CSP で data: の画像を読めないため、SVG を直接描く */
const ICON_PATHS = {
  general: (
    <>
      <path d="M2.5 5h6M12 5h1.5M2.5 11H4M7.5 11h6" />
      <circle cx="10.25" cy="5" r="1.75" />
      <circle cx="5.75" cy="11" r="1.75" />
    </>
  ),
  speech: (
    <>
      <rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25" />
      <path d="M3.25 7.5a4.75 4.75 0 0 0 9.5 0M8 12.25v2" />
    </>
  ),
  correction: (
    <path d="M7 2.5 8.4 6.1 12 7.5 8.4 8.9 7 12.5 5.6 8.9 2 7.5l3.6-1.4ZM12.5 10.5v3M11 12h3M12.5 2v2M11.5 3h2" />
  ),
  dictionary: (
    <>
      <path d="M12.25 1.75v12.5h-8a1.5 1.5 0 0 1-1.5-1.5v-9.5a1.5 1.5 0 0 1 1.5-1.5Z" />
      <path d="M2.75 12.75a1.5 1.5 0 0 1 1.5-1.5h8M6 4.75h3.75M6 7.25h2.5" />
    </>
  ),
  hotkey: (
    <>
      <rect x="1.75" y="4" width="12.5" height="8" rx="1.75" />
      <path d="M4.5 6.75h.01M6.85 6.75h.01M9.15 6.75h.01M11.5 6.75h.01M5.5 9.5h5" />
    </>
  ),
  apps: (
    <>
      <rect x="2" y="2" width="5" height="5" rx="1.25" />
      <rect x="9" y="2" width="5" height="5" rx="1.25" />
      <rect x="2" y="9" width="5" height="5" rx="1.25" />
      <path d="M11.5 9v5M9 11.5h5" />
    </>
  ),
  agent: (
    <>
      <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2Z" />
      <path d="M5.5 7h.01M8 7h.01M10.5 7h.01" />
    </>
  ),
  permissions: (
    <>
      <path d="M8 1.75 13 3.5v4c0 3.25-2.1 5.5-5 6.75C5.1 13 3 10.75 3 7.5v-4Z" />
      <path d="m5.9 7.9 1.5 1.5 2.8-3" />
    </>
  )
} as const

export type CategoryIconName = keyof typeof ICON_PATHS

export function CategoryIcon({ name }: { name: CategoryIconName }) {
  return (
    <svg className="category-icon" viewBox="0 0 16 16" aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  )
}
