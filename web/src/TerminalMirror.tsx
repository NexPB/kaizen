import type { TerminalEvent } from '@kaizen/server/types'
import type { Terminal } from '@xterm/xterm'
import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { BACKGROUND, FOREGROUND, type TerminalState } from './terminal.ts'
import { toast } from './toast.ts'

const MAX_FONT_SIZE = 13
const ANSI = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const

const toBytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))

/** Stops xterm.js from answering a program's queries: Rex answers them, and a second answer would be typed into the program. */
function leaveQueriesToRex({ parser }: Terminal) {
  const queries = [
    { final: 'c' },
    { prefix: '>', final: 'c' },
    { final: 'n' },
    { prefix: '?', final: 'n' },
    { final: 't' },
    { intermediates: '$', final: 'p' },
    { prefix: '?', intermediates: '$', final: 'p' },
  ]
  for (const query of queries) parser.registerCsiHandler(query, () => true)
  parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true)
  for (const color of [4, 10, 11, 12]) parser.registerOscHandler(color, (data) => data.includes('?'))
}

/** Returns a function that sends typed text to the slice's terminal in the order it was typed. */
function typist(sliceId: number) {
  let typed = ''
  let sending = false
  return async (data: string) => {
    typed += data
    if (sending) return
    sending = true
    try {
      while (typed) {
        const next = typed
        typed = ''
        await api.typeInSlice(sliceId, next)
      }
    } catch (e) {
      typed = ''
      toast((e as Error).message)
    }
    sending = false
  }
}

/**
 * The Rex terminal a slice is open in, live; typing in it types in Rex. While `open`, it has the keyboard and Rex's
 * terminal takes the size of this one; otherwise it keeps following out of sight.
 */
export function TerminalMirror({ sliceId, open, onState }: {
  sliceId: number
  open: boolean
  onState: (change: Partial<TerminalState>) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<{ show: () => void; hide: () => void } | null>(null)

  useEffect(() => {
    let current = true
    let stop = () => {}
    async function start(element: HTMLDivElement) {
      const [{ Terminal }] = await Promise.all([import('@xterm/xterm'), import('@xterm/xterm/css/xterm.css')])
      if (!current) return
      const terminal = new Terminal({
        disableStdin: true,
        fontFamily: getComputedStyle(element).getPropertyValue('--fontStack-monospace'),
        fontSize: MAX_FONT_SIZE,
        scrollback: 10_000,
        theme: { background: BACKGROUND, foreground: FOREGROUND },
      })
      leaveQueriesToRex(terminal)
      const type = typist(sliceId)
      terminal.onData((data) => {
        // Focus reports: Rex sends its own, and this page's would tell the program that nobody looks at it.
        if (data !== '\x1b[I' && data !== '\x1b[O') void type(data)
      })
      terminal.attachCustomKeyEventHandler((event) => {
        if (event.key !== 'Enter' || !event.shiftKey || event.isComposing) return true
        // xterm.js sends Shift+Enter as Enter, which submits; Claude Code takes Escape and Enter as a new line.
        if (event.type === 'keydown') void type('\x1b\r')
        event.preventDefault()
        return false
      })
      terminal.open(element)

      const screen = element.querySelector<HTMLElement>('.xterm-screen')!
      const cell = { width: screen.offsetWidth / terminal.cols, height: screen.offsetHeight / terminal.rows }
      let live = false
      let shown = false
      let claimed = ''

      // Rex sizes the terminal to its own tab when that is used; it then shrinks to fit here until this one is used again.
      const fit = () => {
        const scale = Math.min(1, element.clientWidth / (terminal.cols * cell.width), element.clientHeight / (terminal.rows * cell.height))
        const fontSize = Math.floor(MAX_FONT_SIZE * scale * 4) / 4
        if (fontSize !== terminal.options.fontSize) terminal.options.fontSize = fontSize
      }
      const claim = () => {
        if (!live || !shown) return
        const size = { cols: Math.floor(element.clientWidth / cell.width), rows: Math.floor(element.clientHeight / cell.height) }
        if (claimed === `${size.cols}x${size.rows}`) return
        claimed = `${size.cols}x${size.rows}`
        api.sizeSliceTerminal(sliceId, size).catch((e: Error) => {
          claimed = ''
          toast(e.message)
        })
      }
      const claimAgain = () => {
        claimed = ''
        claim()
      }
      let settling: ReturnType<typeof setTimeout>
      const observer = new ResizeObserver(() => {
        fit()
        clearTimeout(settling)
        settling = setTimeout(claim, 150)
      })
      observer.observe(element)
      addEventListener('focus', claimAgain)
      // Before xterm.js, which stops the events it handles.
      element.addEventListener('pointerdown', claim, true)
      element.addEventListener('keydown', claim, true)

      const source = new EventSource(`/api/slices/${sliceId}/terminal`)
      source.onopen = () => {
        live = false
        claimed = ''
      }
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as TerminalEvent
        if (event.kind === 'output') terminal.write(toBytes(event.data))
        if (event.kind === 'screen') {
          // Escape c resets the terminal in the same paint that fills it again.
          terminal.write('\x1bc')
          terminal.write(toBytes(event.data))
          terminal.options.disableStdin = false
          if (!live) {
            live = true
            onState({ connection: 'live' })
            claim()
          }
        }
        if (event.kind === 'resize') {
          // Output written before the resize is parsed at the old size.
          terminal.write('', () => {
            terminal.resize(event.cols, event.rows)
            fit()
          })
          if (claimed !== `${event.cols}x${event.rows}`) claimed = ''
        }
        if (event.kind === 'theme') {
          const background = event.background ?? BACKGROUND
          const foreground = event.foreground ?? FOREGROUND
          const colors = Object.fromEntries(event.palette.filter(([i]) => i < 16).map(([i, color]) => [ANSI[i], color]))
          terminal.options.theme = { ...colors, background, foreground, cursor: event.cursor ?? undefined }
          onState({ background, foreground })
        }
        if (event.kind === 'status') onState({ program: event })
        if (event.kind === 'closed') {
          source.close()
          live = false
          terminal.options.disableStdin = true
          onState({ connection: 'closed' })
        }
      }
      // The browser reconnects by itself unless the server answered with an error.
      source.onerror = () => {
        live = false
        if (source.readyState === EventSource.CLOSED) onState({ connection: 'failed' })
      }
      setView({
        show: () => {
          shown = true
          terminal.focus()
          claim()
        },
        hide: () => {
          shown = false
          if (live && claimed) api.sizeSliceTerminal(sliceId, null).catch(() => {})
          claimed = ''
        },
      })
      stop = () => {
        source.close()
        observer.disconnect()
        clearTimeout(settling)
        removeEventListener('focus', claimAgain)
        terminal.dispose()
      }
    }
    start(box.current!).catch(() => {
      if (current) onState({ connection: 'failed' })
    })
    return () => {
      current = false
      stop()
    }
  }, [sliceId, onState])

  useEffect(() => {
    if (!view || !open) return
    view.show()
    return view.hide
  }, [view, open])

  return <div ref={box} className="slice-terminal-screen" role="region" aria-label="The slice's terminal" />
}
