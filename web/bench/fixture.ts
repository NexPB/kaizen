import type { FileCoverage, FileDiff, HunkCheck, PullRequestDetail, ReviewComment } from '@kaizen/server/types'

export type FixtureSize = { files: number; hunks: number; deleted: number; added: number; comments: number }

/** Pull requests of known shape. `medium` matches a real 36-file PR; `large` is a big refactor. */
export const FIXTURES = {
  typical: { files: 12, hunks: 4, deleted: 6, added: 8, comments: 4 },
  medium: { files: 36, hunks: 8, deleted: 8, added: 11, comments: 12 },
  large: { files: 80, hunks: 10, deleted: 10, added: 14, comments: 24 },
} satisfies Record<string, FixtureSize>

export type FixtureName = keyof typeof FIXTURES

const CONTEXT = 3
const GAP = 40

// Varied TypeScript, so the highlighter sees keywords, strings, comments, generics and long lines.
const TEMPLATES = [
  (n: number) => `export async function loadItem${n}(id: string, options: LoadOptions = {}): Promise<Item | null> {`,
  (n: number) => `  const cached = cache.get(\`item:\${id}:${n}\`) ?? (await fetchItem(id, { retries: 3, timeout: ${n * 10} }));`,
  (n: number) => `  if (cached == null) throw new NotFoundError('item ${n} is missing from the cache and the API');`,
  (n: number) => `  // Items older than ${n} days are refreshed in the background so the list never blocks on them.`,
  (n: number) => `  return items.filter((item) => item.id !== ${n} && item.tags.includes('active')).map((item) => item.name);`,
  (n: number) => `  const total = lines.reduce<number>((sum, line) => sum + line.price * line.quantity, ${n});`,
  () => `}`,
  () => ``,
]

function code(seed: number): string {
  return TEMPLATES[seed % TEMPLATES.length]!(seed)
}

function filePatch(path: string, file: number, size: FixtureSize): string {
  const out = [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`]
  let shift = 0
  for (let h = 0; h < size.hunks; h++) {
    const oldStart = 1 + h * GAP
    const oldCount = CONTEXT * 2 + size.deleted
    const newCount = CONTEXT * 2 + size.added
    out.push(`@@ -${oldStart},${oldCount} +${oldStart + shift},${newCount} @@ export function handler${h}() {`)
    const seed = file * 1000 + h * 50
    for (let i = 0; i < CONTEXT; i++) out.push(` ${code(seed + i)}`)
    for (let i = 0; i < size.deleted; i++) out.push(`-${code(seed + CONTEXT + i)}`)
    for (let i = 0; i < size.added; i++) out.push(`+${code(seed + CONTEXT + i + 1)}`)
    for (let i = 0; i < CONTEXT; i++) out.push(` ${code(seed + 20 + i)}`)
    shift += size.added - size.deleted
  }
  return `${out.join('\n')}\n`
}

/** The response of `GET /api/prs/1`, with or without `?refresh`, for a pull request of the given size. */
export function pullRequest(size: FixtureSize): PullRequestDetail {
  const files: FileDiff[] = Array.from({ length: size.files }, (_, i) => {
    const path = `src/features/module${i}/handler${i}.ts`
    return { path, oldPath: path, status: 'modified', binary: false, patch: filePatch(path, i, size), digest: `d${i}` }
  })
  const comments: ReviewComment[] = Array.from({ length: size.comments }, (_, i) => {
    const file = files[(i * 3) % files.length]!
    return {
      id: i + 1,
      prId: 1,
      path: file.path,
      side: 'new',
      line: CONTEXT + 1,
      startSide: null,
      startLine: null,
      baseSha: null,
      commitSha: 'abc123',
      body: `Rename this so it says what it **does**, not how. See \`loadItem${i}\`.`,
      runId: null,
      githubThreadId: null,
      createdAt: '2026-12-09T10:00:00Z',
      reply: null,
    }
  })
  // A finished test check on every hunk, the most notes the diff can carry.
  const outcomes = ['caught', 'missed', 'needed', 'broke'] as const
  const hunks: HunkCheck[] = files.flatMap((file, i) =>
    Array.from({ length: size.hunks }, (_, h) => {
      const outcome = outcomes[(i + h) % outcomes.length]!
      return {
        path: file.path,
        hunk: h,
        outcome,
        tests: outcome === 'caught' ? [{ name: `Shop.Handler${i}Test › handles case ${h}`, location: `test/handler${i}_test.exs:${h + 10}` }] : [],
        output: outcome === 'missed' ? null : '** (CompileError) lib/shop/handler.ex:12: undefined function load_item/1',
        coveredBy: Array.from({ length: (i + h) % 8 }, (_, t) => `test/shop/handler${t}_test.exs`),
      }
    }),
  )
  // Coverage of every new-side line a file can reach: most run by tests, every fifth by none, every seventh not code.
  const lineCount = size.hunks * (GAP + size.added)
  const coverage: Record<string, FileCoverage> = Object.fromEntries(
    files.map((file, i) => [
      file.path,
      {
        tests: [`test/handler${i}_test.exs`, 'test/shop_test.exs'],
        lines: Array.from({ length: lineCount }, (_, l): [number, number[]] => [l + 1, (l + 1) % 5 === 0 ? [] : [0, 1]]).filter(
          ([line]) => line % 7 !== 0,
        ),
      },
    ]),
  )
  return {
    pr: {
      id: 1,
      url: 'https://github.com/acme/shop/pull/1',
      owner: 'acme',
      repo: 'shop',
      number: 1,
      title: 'Benchmark pull request',
      author: 'octocat',
      state: 'OPEN',
      isDraft: false,
      baseRef: 'main',
      headRef: 'feature',
      headSha: 'abc123',
      isCrossRepository: false,
      headRepo: 'acme/shop',
      maintainerCanModify: false,
      updatedAt: '2026-12-09T10:00:00Z',
      archivedAt: null,
    },
    description: '## Why\n\nCheckout was slow on large carts.\n\n## What\n\n- Cache the totals\n- Batch the price lookups',
    files,
    comments,
    repo: { owner: 'acme', repo: 'shop', clonePath: '/tmp/shop', testCommand: null },
    runs: [],
    viewed: [],
    triage: { running: false, error: null, skipped: [] },
    grouping: { running: false, error: null, grouping: null },
    testCheck: { command: 'mix deps.get && mix test', running: false, measured: 0, files: 0, done: 0, total: 0, error: null, hunks, coverage, approval: null, unsandboxed: false },
    pushRefusal: null,
    slice: null,
    cached: true,
  }
}
