import type { Workspace } from '@kaizen/server/types'

const WORKSPACE_KEY = 'kaizen.workspace'

/** The workspace last picked on any page. */
export function getWorkspace(): Workspace {
  return localStorage.getItem(WORKSPACE_KEY) === 'personal' ? 'personal' : 'work'
}

export function setWorkspace(workspace: Workspace) {
  localStorage.setItem(WORKSPACE_KEY, workspace)
}
