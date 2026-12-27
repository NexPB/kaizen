import type { RunEvent } from '@kaizen/server/types'
import {
  BookIcon,
  ChecklistIcon,
  ChevronRightIcon,
  FileAddedIcon,
  FileDirectoryIcon,
  FileIcon,
  GlobeIcon,
  HubotIcon,
  PencilIcon,
  PlugIcon,
  SearchIcon,
  TerminalIcon,
  ToolsIcon,
  type Icon,
} from '@primer/octicons-react'
import { memo, useEffect, useRef, useState } from 'react'
import { Markdown } from './Markdown.tsx'

/** `tally` groups calls in the summary; `distinct` counts distinct arguments instead of calls. */
type Tool = {
  icon: Icon
  verb: string
  hideArg?: boolean
  tally?: { verb: string; one: string; many: string; distinct?: boolean }
}

const reads = { verb: 'read', one: 'file', many: 'files', distinct: true }
const edits = { verb: 'edited', one: 'file', many: 'files', distinct: true }
const searches = { verb: 'searched', one: 'time', many: 'times' }
const fetches = { verb: 'fetched', one: 'page', many: 'pages' }
const subagents = { verb: 'started', one: 'subagent', many: 'subagents' }

const TOOLS: Record<string, Tool> = {
  Read: { icon: FileIcon, verb: 'Read', tally: reads },
  Edit: { icon: PencilIcon, verb: 'Edited', tally: edits },
  MultiEdit: { icon: PencilIcon, verb: 'Edited', tally: edits },
  NotebookEdit: { icon: PencilIcon, verb: 'Edited', tally: edits },
  Write: { icon: FileAddedIcon, verb: 'Wrote', tally: edits },
  Bash: { icon: TerminalIcon, verb: 'Ran', tally: { verb: 'ran', one: 'command', many: 'commands' } },
  Grep: { icon: SearchIcon, verb: 'Searched for', tally: searches },
  Glob: { icon: FileDirectoryIcon, verb: 'Listed', tally: searches },
  WebFetch: { icon: GlobeIcon, verb: 'Fetched', tally: fetches },
  WebSearch: { icon: GlobeIcon, verb: 'Searched the web for', tally: fetches },
  Agent: { icon: HubotIcon, verb: 'Started a subagent:', tally: subagents },
  Task: { icon: HubotIcon, verb: 'Started a subagent:', tally: subagents },
  Skill: { icon: BookIcon, verb: 'Used the skill', tally: { verb: 'used', one: 'skill', many: 'skills' } },
  TodoWrite: { icon: ChecklistIcon, verb: 'Updated its to-do list', hideArg: true },
}

type Call = { tool: Tool; arg: string }

function parseCall(text: string): Call {
  const space = text.indexOf(' ')
  const name = space < 0 ? text : text.slice(0, space)
  const arg = readArg(space < 0 ? '' : text.slice(space + 1))
  const known = TOOLS[name]
  if (known) return { tool: known, arg: known.hideArg ? '' : arg }
  const mcp = name.match(/^mcp__(.+?)__(.+)$/)
  if (mcp) return { tool: { icon: PlugIcon, verb: `Called ${mcp[1]} ${mcp[2]}` }, arg }
  return { tool: { icon: ToolsIcon, verb: name }, arg }
}

// Calls logged before the server named these keys hold their input as JSON, cut at 200 characters.
function readArg(arg: string): string {
  if (!arg.startsWith('{')) return arg
  return arg.match(/"(?:url|query|skill|description)":"((?:[^"\\]|\\.)*)"/)?.[1] ?? arg
}

/** Sums up tool calls and messages, most frequent first, e.g. "Ran 4 commands, read 2 files · 3 messages". */
export function summarize(events: RunEvent[]): string {
  const tallies = new Map<string, { label: NonNullable<Tool['tally']>; args: string[] }>()
  let other = 0
  let messages = 0
  for (const e of events) {
    if (e.kind === 'text') {
      messages++
      continue
    }
    const { tool, arg } = parseCall(e.text)
    if (!tool.tally) {
      other++
      continue
    }
    const key = `${tool.tally.verb} ${tool.tally.many}`
    const entry = tallies.get(key) ?? { label: tool.tally, args: [] }
    entry.args.push(arg)
    tallies.set(key, entry)
  }
  const parts = [...tallies.values()]
    .map(({ label, args }) => ({ label, n: label.distinct ? new Set(args).size : args.length }))
    .sort((a, b) => b.n - a.n)
    .map(({ label, n }) => `${label.verb} ${n} ${n === 1 ? label.one : label.many}`)
  if (other > 0) parts.push(`made ${other} other ${other === 1 ? 'call' : 'calls'}`)
  const calls = parts.join(', ')
  const said = messages > 0 ? `${messages} ${messages === 1 ? 'message' : 'messages'}` : ''
  const line = [calls, said].filter(Boolean).join(' · ')
  return line.charAt(0).toUpperCase() + line.slice(1)
}

/** One tool call: an icon and a verb, then its argument on one line; `refused` marks a call permissions denied. */
const ToolCall = memo(function ToolCall({ text, refused }: { text: string; refused?: boolean }) {
  const { tool, arg } = parseCall(text)
  const Glyph = tool.icon
  return (
    <li className={`step step-tool${refused ? ' step-refused' : ''}`}>
      <Glyph size={16} className="step-icon" />
      <span className="step-verb">{tool.verb}</span>
      {arg && (
        <code className="step-arg" title={arg}>
          {arg.split('\n', 1)[0]}
        </code>
      )}
      {refused && <span className="label label-attention">Refused</span>}
    </li>
  )
})

const Message = memo(function Message({ text }: { text: string }) {
  return (
    <li className="step step-text markdown">
      <Markdown>{text}</Markdown>
    </li>
  )
})

type StepsProps = { events: RunEvent[]; refused: Set<string>; live: boolean }

/** The agent's messages and tool calls in order; while `live`, it follows the newest step unless scrolled up. */
export function Steps({ events, refused, live }: StepsProps) {
  const list = useRef<HTMLOListElement>(null)
  const following = useRef(true)

  useEffect(() => {
    const el = list.current
    if (live && el && following.current) el.scrollTop = el.scrollHeight
  }, [events.length, live])

  const [opened, setOpened] = useState(live)
  const refusedCalls = events.filter((e) => e.kind === 'tool' && refused.has(e.text)).length

  return (
    <details className="steps" open={live} onToggle={(e) => setOpened(e.currentTarget.open)}>
      <summary>
        <ChevronRightIcon size={16} className="steps-chevron" />
        <span>
          {summarize(events)}
          {refusedCalls > 0 && (
            <>
              {' · '}
              <span className="steps-refused">
                {refusedCalls} {refusedCalls === 1 ? 'call' : 'calls'} refused
              </span>
            </>
          )}
        </span>
      </summary>
      {(opened || live) && (
        <ol
          ref={list}
          className="step-list"
          onScroll={(e) => {
            const el = e.currentTarget
            following.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8
          }}
        >
          {events.map((e) =>
            e.kind === 'text' ? (
              <Message key={e.seq} text={e.text} />
            ) : (
              <ToolCall key={e.seq} text={e.text} refused={refused.has(e.text)} />
            ),
          )}
        </ol>
      )}
    </details>
  )
}
