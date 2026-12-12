import { chromium, type Page } from 'playwright-core'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { preview } from 'vite'
import { FIXTURES, pullRequest, type FixtureName } from './fixture.ts'

const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '5' },
    fixture: { type: 'string', multiple: true },
    throttle: { type: 'string', default: '1' },
    headed: { type: 'boolean', default: false },
  },
})

/** A metric's budget in ms; the bench fails when a median exceeds it. */
type Metric = { name: string; budget: number }

const METRICS: Metric[] = [
  { name: 'open: first diff line', budget: 1000 },
  { name: 'open: visible files rendered', budget: 1500 },
  { name: 'open: total blocking time', budget: 300 },
  { name: 'open: longest frame', budget: 200 },
  { name: 'select line: input to paint', budget: 100 },
  { name: 'select line: composer shown', budget: 150 },
  // A keystroke's paint mostly waits for headless Chrome's next frame, so typing counts delay plus handling only.
  { name: 'type comment: slowest keystroke handled', budget: 16 },
  { name: 'split view: visible files rendered', budget: 1000 },
  { name: 'split view: input to paint', budget: 200 },
  { name: 'collapse file: input to paint', budget: 100 },
  { name: 'scroll: longest frame', budget: 50 },
  { name: 'scroll: frames over 50 ms', budget: 0 },
]

// Runs before the app: records long tasks, slow input events and the gap between frames.
const OBSERVE = () => {
  const bench = { longTasks: [] as [number, number][], events: [] as [number, number, number][], frames: [] as [number, number][] }
  Object.assign(window, { __bench: bench })
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) bench.longTasks.push([e.startTime, e.duration])
  }).observe({ type: 'longtask', buffered: true })
  new PerformanceObserver((list) => {
    for (const e of list.getEntries() as PerformanceEventTiming[]) {
      if (e.interactionId) bench.events.push([e.startTime, e.duration, e.processingEnd - e.startTime])
    }
  }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit)
  let last = performance.now()
  const frame = (now: number) => {
    bench.frames.push([last, now - last])
    last = now
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

type Window = { from: number; to: number }

/** Long tasks, slow interactions and frame gaps that started inside a window of page time. */
async function measure(page: Page, { from, to }: Window) {
  await page.waitForTimeout(200)
  return page.evaluate(
    ([from, to]) => {
      const { longTasks, events, frames } = (window as any).__bench as {
        longTasks: [number, number][]
        events: [number, number, number][]
        frames: [number, number][]
      }
      const inside = <T extends [number, ...unknown[]]>(xs: T[]) => xs.filter(([t]) => t >= from && t <= to)
      const tasks = inside(longTasks)
      const gaps = inside(frames).map(([, d]) => d)
      return {
        blocking: tasks.reduce((sum, [, d]) => sum + Math.max(0, d - 50), 0),
        longestFrame: Math.max(0, ...gaps),
        slowFrames: gaps.filter((d) => d > 50).length,
        slowestInput: Math.max(0, ...inside(events).map(([, d]) => d)),
        slowestHandling: Math.max(0, ...inside(events).map(([, , h]) => h)),
      }
    },
    [from, to],
  )
}

const now = (page: Page) => page.evaluate(() => performance.now())

/** Waits until every file in the viewport shows lines in the given view: `single` is unified. */
function visibleFiles(page: Page, view: 'single' | 'split') {
  return page.waitForFunction(
    (view) => {
      const hosts = [...document.querySelectorAll('.diff')].filter((h) => {
        const { top, bottom } = h.getBoundingClientRect()
        return bottom > 0 && top < innerHeight
      })
      return hosts.length > 0 && hosts.every((h) => h.shadowRoot?.querySelector(`pre[data-diff-type="${view}"] [data-line]`))
    },
    view,
    { polling: 'raf', timeout: 60_000 },
  )
}

async function scenario(page: Page, url: string): Promise<Record<string, number>> {
  const result: Record<string, number> = {}

  await page.goto(`${url}/#/prs/1/files`)
  await page.waitForFunction(() => document.querySelector('.diff')?.shadowRoot?.querySelector('[data-line]'), null, { polling: 'raf' })
  result['open: first diff line'] = await now(page)
  await visibleFiles(page, 'single')
  result['open: visible files rendered'] = await now(page)
  await page.waitForTimeout(500)
  const opened = await measure(page, { from: 0, to: await now(page) })
  result['open: total blocking time'] = opened.blocking
  result['open: longest frame'] = opened.longestFrame

  await page.locator('.file').nth(1).scrollIntoViewIfNeeded()
  await visibleFiles(page, 'single')
  const line = page.locator('.diff').nth(1).locator('[data-column-number][data-line-type="change-addition"]').nth(2)
  await line.scrollIntoViewIfNeeded()
  let from = await now(page)
  await line.click()
  await page.locator('.thread textarea').waitFor()
  result['select line: composer shown'] = (await now(page)) - from
  result['select line: input to paint'] = (await measure(page, { from, to: await now(page) })).slowestInput

  const comment = 'Rename this so it says what it does, not how.'
  from = await now(page)
  await page.keyboard.type(comment, { delay: 30 })
  const typed = await page.locator('.thread textarea').inputValue()
  if (typed !== comment) throw new Error(`The comment box holds ${JSON.stringify(typed)} after typing`)
  result['type comment: slowest keystroke handled'] = (await measure(page, { from, to: await now(page) })).slowestHandling
  await page.keyboard.press('Escape')

  await page.evaluate(() => scrollTo(0, 0))
  from = await now(page)
  await page.getByRole('button', { name: 'Split' }).click()
  await visibleFiles(page, 'split')
  result['split view: visible files rendered'] = (await now(page)) - from
  result['split view: input to paint'] = (await measure(page, { from, to: await now(page) })).slowestInput
  await page.getByRole('button', { name: 'Unified' }).click()
  await visibleFiles(page, 'single')

  from = await now(page)
  await page.getByRole('button', { name: 'Collapse file' }).first().click()
  await page.locator('.file-collapsed').first().waitFor()
  result['collapse file: input to paint'] = (await measure(page, { from, to: await now(page) })).slowestInput

  await page.evaluate(() => scrollTo(0, 0))
  await page.mouse.move(700, 500)
  from = await now(page)
  const height = await page.evaluate(() => document.documentElement.scrollHeight)
  for (let y = 0; y < Math.min(height, 40_000); y += 300) {
    await page.mouse.wheel(0, 300)
    await page.waitForTimeout(16)
  }
  const scrolled = await measure(page, { from, to: await now(page) })
  result['scroll: longest frame'] = scrolled.longestFrame
  result['scroll: frames over 50 ms'] = scrolled.slowFrames

  return result
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

const runs = Number(args.runs)
const throttle = Number(args.throttle)
const fixtures = (args.fixture ?? Object.keys(FIXTURES)) as FixtureName[]

const server = await preview({ root: fileURLToPath(new URL('..', import.meta.url)), preview: { port: 4190, open: false } })
const url = server.resolvedUrls!.local[0]!.replace(/\/$/, '')
const browser = await chromium.launch({ channel: 'chrome', headless: !args.headed })
let failed = false

try {
  for (const name of fixtures) {
    const detail = JSON.stringify(pullRequest(FIXTURES[name]))
    const samples: Record<string, number>[] = []
    for (let i = 0; i < runs; i++) {
      const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } })
      const page = await context.newPage()
      await page.route('**/api/**', (route) => {
        const path = new URL(route.request().url()).pathname
        const body = path === '/api/prs/1' || path === '/api/prs/1/refresh' ? detail : path.endsWith('/worktree') ? '{"uncommitted":[]}' : '[]'
        return route.fulfill({ contentType: 'application/json', body })
      })
      await page.addInitScript(OBSERVE)
      if (throttle > 1) {
        const cdp = await context.newCDPSession(page)
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
      }
      samples.push(await scenario(page, url))
      await context.close()
    }

    const size = FIXTURES[name]
    const lines = size.files * size.hunks * (6 + size.deleted + size.added)
    console.log(`\n${name}: ${size.files} files, ${lines} diff lines, ${runs} runs, CPU ${throttle}x slower`)
    console.log(`${'metric'.padEnd(42)}${'median'.padStart(9)}${'worst'.padStart(9)}${'budget'.padStart(9)}`)
    for (const { name: metric, budget } of METRICS) {
      const values = samples.map((s) => s[metric]!)
      const mid = median(values)
      const over = mid > budget
      failed ||= over
      const ms = (n: number) => `${Math.round(n)}`.padStart(9)
      console.log(`${metric.padEnd(42)}${ms(mid)}${ms(Math.max(...values))}${ms(budget)}${over ? '  over budget' : ''}`)
    }
  }
} finally {
  await browser.close()
  await server.close()
}

process.exit(failed ? 1 : 0)
