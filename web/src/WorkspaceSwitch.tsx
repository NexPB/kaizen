import type { Workspace } from '@kaizen/server/types'

export function WorkspaceSwitch({ workspace, onChange }: { workspace: Workspace; onChange: (workspace: Workspace) => void }) {
  return (
    <div className="segmented" role="group" aria-label="Workspace">
      {(['work', 'personal'] as const).map((w) => (
        <button key={w} className="segmented-item" aria-pressed={workspace === w} onClick={() => onChange(w)}>
          {w === 'work' ? 'Work' : 'Personal'}
        </button>
      ))}
    </div>
  )
}
