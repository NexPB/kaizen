/** Parses the server's SQLite `datetime('now')` value, which is UTC without a zone suffix. */
export function parseServerTime(value: string): Date {
  return new Date(`${value.replace(' ', 'T')}Z`)
}

const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
]

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

export function timeAgo(value: string): string {
  const seconds = (parseServerTime(value).getTime() - Date.now()) / 1000
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit)
  }
  return 'just now'
}

/** Formats the time from `from` to `to`, or to now when `to` is omitted. */
export function duration(from: string, to?: string): string {
  const end = to ? parseServerTime(to).getTime() : Date.now()
  const seconds = Math.max(0, Math.round((end - parseServerTime(from).getTime()) / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}
