/** Renders plain text with `backtick` spans as inline code; everything else stays text. */
export function Text({ children }: { children: string }) {
  return children.split(/(`[^`\n]+`)/).map((part, i) =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : part,
  )
}
