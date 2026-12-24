import type { TerminalEvent } from '@kaizen/server/types'
import type { Terminal } from '@xterm/xterm'
import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { toast } from './toast.ts'

const MAX_FONT_SIZE = 13
const ANSI = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const
const BACKGROUND = '#282c34'
const FOREGROUND = '#ffffff'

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

/** The Rex terminal a slice is open in, live, at the size it has in Rex; typing in it types in Rex. */
export function TerminalMirror({ sliceId }: { sliceId: number }) {
  const box = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'connecting' | 'live' | 'closed' | 'failed'>('connecting')

  useEffect(() => {
    let current = true
    let stop = () => {}
    async function start(element: HTMLDivElement) {
      const [{ Terminal }] = await Promise.all([import('@xterm/xterm'), import('@xterm/xterm/css/xterm.css')])
      if (!current) return
      const fontFamily = getComputedStyle(element).getPropertyValue('--fontStack-monospace')
      const terminal = new Terminal({
        disableStdin: true,
        fontFamily,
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

      const fit = () => {
        const screen = element.querySelector<HTMLElement>('.xterm-screen')
        if (!screen?.offsetWidth || !element.clientWidth) return
        const widthPerPixel = screen.offsetWidth / terminal.options.fontSize!
        const fontSize = Math.min(MAX_FONT_SIZE, Math.floor((element.clientWidth / widthPerPixel) * 4) / 4)
        if (fontSize !== terminal.options.fontSize) terminal.options.fontSize = fontSize
      }
      const observer = new ResizeObserver(fit)
      observer.observe(element)

      const source = new EventSource(`/api/slices/${sliceId}/terminal`)
      source.onmessage = ({ data }) => {
        const event = JSON.parse(data) as TerminalEvent
        if (event.kind === 'output') terminal.write(toBytes(event.data))
        if (event.kind === 'screen') {
          terminal.reset()
          terminal.write(toBytes(event.data))
          terminal.options.disableStdin = false
          setState('live')
        }
        if (event.kind === 'resize') {
          // Output written before the resize is parsed at the old size.
          terminal.write('', () => {
            terminal.resize(event.cols, event.rows)
            requestAnimationFrame(fit)
          })
        }
        if (event.kind === 'theme') {
          const background = event.background ?? BACKGROUND
          const colors = Object.fromEntries(event.palette.filter(([i]) => i < 16).map(([i, color]) => [ANSI[i], color]))
          terminal.options.theme = {
            ...colors,
            background,
            foreground: event.foreground ?? FOREGROUND,
            cursor: event.cursor ?? undefined,
          }
          element.parentElement!.style.background = background
        }
        if (event.kind === 'closed') {
          source.close()
          terminal.options.disableStdin = true
          setState('closed')
        }
      }
      // The browser reconnects by itself unless the server answered with an error.
      source.onerror = () => {
        if (source.readyState === EventSource.CLOSED) setState('failed')
      }
      stop = () => {
        source.close()
        observer.disconnect()
        terminal.dispose()
      }
    }
    start(box.current!).catch(() => {
      if (current) setState('failed')
    })
    return () => {
      current = false
      stop()
    }
  }, [sliceId])

  return (
    <>
      <div className="terminal-mirror" hidden={state === 'failed'} aria-busy={state === 'connecting'}>
        <div ref={box} role="region" aria-label="The slice's terminal" />
      </div>
      {state === 'closed' && <p className="muted">The terminal closed. Show in Rex opens it again.</p>}
      {state === 'failed' && <p className="muted">Kaizen cannot show the terminal here. Show in Rex brings it to the front there.</p>}
    </>
  )
}
