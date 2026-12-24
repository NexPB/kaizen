import type { TerminalEvent } from '@kaizen/server/types'

/** Rex's built-in colors. */
export const BACKGROUND = '#282c34'
export const FOREGROUND = '#ffffff'

export type TerminalState = {
  connection: 'connecting' | 'live' | 'closed' | 'failed'
  program: Extract<TerminalEvent, { kind: 'status' }> | null
  background: string
  foreground: string
}

export const CONNECTING: TerminalState = { connection: 'connecting', program: null, background: BACKGROUND, foreground: FOREGROUND }
