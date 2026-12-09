import type { ReviewComment, Side } from '@kaizen/server/types'

type Lines = Pick<ReviewComment, 'side' | 'line' | 'startSide' | 'startLine'>

/** Names a multi-line comment's lines as GitHub does, such as `-4 to +6`; null for a single line. */
export function lineRange({ side, line, startSide, startLine }: Lines): string | null {
  if (startSide === null || startLine === null) return null
  const ref = (s: Side, n: number) => `${s === 'old' ? '-' : '+'}${n}`
  return `${ref(startSide, startLine)} to ${ref(side, line)}`
}
