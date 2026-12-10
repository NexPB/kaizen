/** Kinds a comment can be tagged with, written as `[kind] ` at the start of its body so the agent reads them too. */
export const KINDS = ['question', 'nit', 'change'] as const

const TAG = /^\[([a-z][a-z-]*)\]\s*/i

/** The comment's leading `[kind]` tag, if any, and the body after it. */
export function splitKind(body: string): { kind: string | null; rest: string } {
  const match = body.match(TAG)
  return match ? { kind: match[1]!.toLowerCase(), rest: body.slice(match[0].length) } : { kind: null, rest: body }
}

/** `body` tagged `kind`, or untagged when it already is `kind`. */
export function toggleKind(body: string, kind: string): string {
  const { kind: current, rest } = splitKind(body)
  return current === kind ? rest : `[${kind}] ${rest}`
}
