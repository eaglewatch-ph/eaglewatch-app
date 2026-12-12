// Server component — layout wrapper for all admin list pages

interface MasterListShellProps {
  title: string
  description?: string
  actions?: React.ReactNode
  /** Page-wide banner slot, above the table — e.g. `<ReadOnlyNotice>`. */
  notice?: React.ReactNode
  children: React.ReactNode
}

export default function MasterListShell({
  title,
  description,
  actions,
  notice,
  children,
}: MasterListShellProps) {
  return (
    <div className="p-6">
      <div className="flex items-start justify-between mb-6">
        <div>
          <h1 className="text-xl font-bold text-gray-900">{title}</h1>
          {description && (
            <p className="text-sm text-gray-500 mt-0.5">{description}</p>
          )}
        </div>
        {actions}
      </div>
      {notice}
      {children}
    </div>
  )
}
