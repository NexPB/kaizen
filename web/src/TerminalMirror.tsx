import type { TerminalEvent } from '@kaizen/server/types'
import { useEffect, useRef, useState } from 'react'

const MAX_FONT_SIZE = 13
const ANSI = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const
const BACKGROUND = '#282c34'
const FOREGROUND = '#ffffff'

const toBytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))

/** The Rex terminal a slice is open in, live and read-only, at the size it has in Rex. */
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
        <div ref={box} role="region" aria-label="The slice's terminal, read-only" />
      </div>
      {state === 'closed' && <p className="muted">The terminal closed. Show terminal opens it again.</p>}
      {state === 'failed' && <p className="muted">Kaizen cannot mirror the terminal here. Show terminal brings it to the front in Rex.</p>}
    </>
  )
}
