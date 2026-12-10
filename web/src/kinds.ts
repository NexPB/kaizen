/** Kinds a comment can be tagged with, written as `[kind] ` at the start of its body so the agent reads them too. */
export const KINDS = ['question', 'nit', 'change'] as const

const TAG = /^\[([a-z][a-z-]*)\]\s*/i

/** The comment's leading `[kind]` tag, if any, and the body after it. */
export function splitKind(body: string): { kind: string | null; rest: string } {
  const match = body.match(TAG)
  return match ? { kind: match[1]!.toLowerCase(), rest: body.slice(match[0].length) } : { kind: null, rest: body }
}

/** `rest` with the leading tag of `kind`, or untagged when `kind` is null. */
export function withKind(kind: string | null, rest: string): string {
  return kind ? `[${kind}] ${rest}` : rest
}
