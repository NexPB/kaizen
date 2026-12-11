import { CheckIcon, KebabHorizontalIcon } from '@primer/octicons-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type ToggleEvent } from 'react'

/** `checked` makes the item one choice of a single-select menu, marked with a check when true. */
export type MenuItem = { label: string; icon: ReactNode; onSelect: () => void; checked?: boolean }

/** A "⋯" button that opens `items` in a menu under its right edge; `label` names the button for screen readers. */
export function ActionMenu({ label, items, className = '' }: { label: string; items: MenuItem[]; className?: string }) {
  return (
    <Menu label={label} items={items} className={`btn-sm btn-invisible btn-icon ${className}`} title={label} align="right">
      <KebabHorizontalIcon size={16} />
    </Menu>
  )
}

/**
 * A button showing `children` that opens `items` in a menu under its `align` edge.
 * `label` names the button and the menu for screen readers.
 */
export function Menu(props: {
  label: string
  items: MenuItem[]
  children: ReactNode
  className?: string
  title?: string
  align: 'left' | 'right'
}) {
  const { label, items, children, className = '', title, align } = props
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const close = () => menu.current?.hidePopover()
    addEventListener('scroll', close, { capture: true, passive: true })
    addEventListener('resize', close)
    return () => {
      removeEventListener('scroll', close, { capture: true })
      removeEventListener('resize', close)
    }
  }, [open])

  function onBeforeToggle(event: ToggleEvent<HTMLDivElement>) {
    if (event.newState !== 'open' || !button.current) return
    const { bottom, left, right } = button.current.getBoundingClientRect()
    const style = event.currentTarget.style
    style.top = `${bottom + 4}px`
    if (align === 'left') style.left = `${left}px`
    else style.right = `${document.documentElement.clientWidth - right}px`
  }

  function onToggle(event: ToggleEvent<HTMLDivElement>) {
    const opened = event.newState === 'open'
    setOpen(opened)
    if (!opened) return
    const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.menu-item')]
    ;(all.find((item) => item.getAttribute('aria-checked') === 'true') ?? all[0])?.focus()
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.menu-item')]
    const step = event.key === 'ArrowDown' ? 1 : -1
    all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus()
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`btn ${className}`}
        aria-label={label}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        popoverTarget={id}
      >
        {children}
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        aria-label={label}
        className="menu"
        onBeforeToggle={onBeforeToggle}
        onToggle={onToggle}
        onKeyDown={onKeyDown}
      >
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={item.checked}
            className="menu-item"
            onClick={() => {
              menu.current?.hidePopover()
              item.onSelect()
            }}
          >
            {item.checked !== undefined && (
              <span className="menu-item-check">{item.checked && <CheckIcon size={16} />}</span>
            )}
            {item.icon}
            {item.label}
          </button>
        ))}
      </div>
    </>
  )
}
