import type { GitHubThread } from '@kaizen/server/types'

/** The thread's conversation as Markdown quotes, to start a comment for the agent with. */
export function quoteThread(thread: GitHubThread): string {
  const quote = (text: string) => text.trim().split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')
  return thread.comments.map((c) => `${quote(`**${c.author}** on GitHub:`)}\n>\n${quote(c.body)}`).join('\n\n') + '\n\n'
}
