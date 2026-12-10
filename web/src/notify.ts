/** Asks for permission to show desktop notifications, once; browsers allow the prompt only from a click. */
export function askToNotify() {
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission()
}

/** Shows a desktop notification while the window is not focused; clicking it focuses the window and opens `href`. */
export function notify(title: string, body: string, href: string) {
  if (document.hasFocus() || !('Notification' in window) || Notification.permission !== 'granted') return
  const notification = new Notification(title, { body, tag: href })
  notification.onclick = () => {
    window.focus()
    location.hash = href
    notification.close()
  }
}
