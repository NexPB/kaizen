import { createContext, useContext } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'

const plugins = [remarkGfm, remarkBreaks]

const InLink = createContext(false)

// Only GitHub sees requests to these hosts, so an image there can neither carry data out nor tell its author who viewed it.
function isGitHubImage(src: string): boolean {
  const url = URL.parse(src)
  if (url?.protocol !== 'https:' || url.port !== '') return false
  return url.hostname.endsWith('.githubusercontent.com') || (url.hostname === 'github.com' && url.pathname.startsWith('/user-attachments/assets/'))
}

const components: Components = {
  a: ({ href, title, children }) => (
    <a href={href} title={title} target="_blank" rel="noreferrer">
      <InLink value={true}>{children}</InLink>
    </a>
  ),
  img: function Image({ src, alt, title }) {
    const inLink = useContext(InLink)
    if (typeof src === 'string' && isGitHubImage(src)) return <img src={src} alt={alt} title={title} />
    const label = alt || src
    if (inLink || !src) return <>{label}</>
    return (
      <a href={src} title={title} target="_blank" rel="noreferrer noopener">
        {label}
      </a>
    )
  },
}

/**
 * Renders GitHub-flavored Markdown as GitHub renders a comment, where a single newline breaks the line; style it with `.markdown`.
 * Images load only from `*.githubusercontent.com` and `github.com/user-attachments/assets/`; any other image is a link to it, or its alt text inside a link.
 */
export function Markdown({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={plugins} components={components}>
      {children}
    </ReactMarkdown>
  )
}
