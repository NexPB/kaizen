import type { CommentReply, GitHubThread } from '@kaizen/server/types'

/** The thread's conversation as Markdown quotes, to start a comment for the agent with. */
export function quoteThread(thread: GitHubThread): string {
  const quote = (text: string) => text.trim().split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')
  return thread.comments.map((c) => `${quote(`**${c.author}** on GitHub:`)}\n>\n${quote(c.body)}`).join('\n\n') + '\n\n'
}

/** A reply to the thread's author in the format of the pr-loop skill: the verdict, then the agent's reason. */
export function draftGitHubReply(reply: CommentReply): string {
  const verdict = {
    changed: `**Addressed** ✅ in ${reply.commits.map((sha) => sha.slice(0, 7)).join(', ')}`,
    no_change: '**No change needed**',
    declined: '**Not addressed** ❌',
  }[reply.action]
  return `${verdict}\n\n${reply.reason}\n`
}
