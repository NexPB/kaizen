import { useEffect, useState } from 'react'
import { api } from './api.ts'

/** Returns why the server cannot open terminals; null when it can, and until it answers. */
export function useTerminalProblem(): string | null {
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    let current = true
    api.getTerminalProblem().then(
      ({ problem }) => current && setProblem(problem),
      () => {},
    )
    return () => {
      current = false
    }
  }, [])
  return problem
}
