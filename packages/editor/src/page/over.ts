// What lies over the game's picture: its texts, buttons and gauges are elements of the page and in no scene.

/** Around an element, so many of those that hold it are named. */
const AROUND = 3
const PICTURES = /^(img|svg|video|canvas|input|button|select|textarea|progress|meter)$/

/** The words that one can read there. */
export const wordsOf = (el: HTMLElement | null) =>
  // biome-ignore lint/performance/useDomNodeTextContent: the other one has what is hidden, too.
  (el?.innerText ?? '').replace(/\s+/g, ' ').trim()
const named = (el: Element) =>
  `${el.localName}${el.id ? `#${el.id}` : ''}${[...el.classList]
    .slice(0, 3)
    .map(c => `.${c}`)
    .join('')}`

/** Whether it shows something of its own. A sheet over the whole window that only holds others does not. */
function shows(el: Element): boolean {
  if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
  if ([...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) return true
  const { width, height } = el.getBoundingClientRect()
  if (width * height > (innerWidth * innerHeight) / 4) return false
  const { backgroundColor, backgroundImage, borderStyle } = getComputedStyle(el)
  const clear = backgroundColor === 'transparent' || /, 0\)$/.test(backgroundColor)
  return PICTURES.test(el.localName) || !clear || backgroundImage !== 'none' || borderStyle !== 'none'
}

/** The element at a point of the window, in words, if it is over the game's picture. */
export function over(x: number, y: number, game: Element | undefined): string | undefined {
  // Most of them let the pointer through to the game.
  const solid = new CSSStyleSheet()
  solid.replaceSync('* { pointer-events: auto !important }')
  const sheets = [...document.adoptedStyleSheets]
  document.adoptedStyleSheets = [...sheets, solid]
  const all = document.elementsFromPoint(x, y)
  document.adoptedStyleSheets = sheets
  const at = all.indexOf(game ?? document.querySelector('canvas')!)
  // Beside the picture, or before there is one, there is only the page.
  const el = (at < 0 ? all : all.slice(0, at)).find(shows)
  if (!el) return
  const path: string[] = []
  for (let e: Element | null = el; e && e !== document.body && path.length <= AROUND; e = e.parentElement)
    path.unshift(named(e))
  const words = wordsOf(el as HTMLElement).slice(0, 160)
  return `${path.join(' > ')}${words && ` "${words}"`}`
}
