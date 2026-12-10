/** A finding of `/code-review` on lines `startLine` (null for one line) to `line` of `path` at the reviewed head. */
export type Finding = {
  severity: string
  path: string
  startLine: number | null
  line: number
  text: string
}

/** An answer cut into its findings and the Markdown around them, in order. */
export type Segment = { markdown: string } | { finding: Finding }

// `/code-review` lists each finding as `1. 🔴 Important `path:12`: …`, its next paragraphs indented under it.
const ITEM = /^\d+\.\s+(?:\S+\s+)?(Important|Pre-existing|Nit)\s+`([^`\s]+?):(\d+)(?:-(\d+))?`:\s*(.*)$/

export function splitFindings(answer: string): Segment[] {
  const segments: Segment[] = []
  let markdown: string[] = []
  const lines = answer.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const item = lines[i]!.match(ITEM)
    if (!item) {
      markdown.push(lines[i]!)
      continue
    }
    const body = [item[5]!]
    while (i + 1 < lines.length && (lines[i + 1]!.trim() === '' || /^\s/.test(lines[i + 1]!))) {
      body.push(lines[++i]!.replace(/^ {1,3}/, ''))
    }
    if (markdown.join('').trim()) segments.push({ markdown: markdown.join('\n') })
    markdown = []
    const [first, last] = [Number(item[3]), item[4] === undefined ? null : Number(item[4])]
    segments.push({
      finding: {
        severity: item[1]!,
        path: item[2]!,
        startLine: last === null ? null : first,
        line: last ?? first,
        text: body.join('\n').trim(),
      },
    })
  }
  if (markdown.join('').trim()) segments.push({ markdown: markdown.join('\n') })
  return segments
}
