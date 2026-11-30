// "Where am I pressing": a soft glow under every finger (or the pressed mouse button) that follows it and
// ripples out on release. Lives on <body>, outside the scaled #root, so plain viewport coordinates fit.
// Touch events (not pointer events) for fingers: pointer events get cancelled as soon as a list scrolls,
// touch events keep coming until the finger lifts.
const opts = { capture: true, passive: true }

// a screen can make the glow a given size (px) for presses that start on certain elements: the drawing canvas
// sizes it to the eraser. null = the usual 26px glow.
type Sizer = (target: EventTarget | null) => number | null
let sizer: Sizer | null = null
export function setGlowSize(fn: Sizer | null) {
  sizer = fn
}

export function installTouchGlow() {
  const dots = new Map<string, HTMLDivElement>()
  const down = (id: string, x: number, y: number, target: EventTarget | null) => {
    dots.get(id)?.remove()
    const el = document.createElement('div')
    el.className = 'touch-glow'
    const d = sizer?.(target)
    if (d) Object.assign(el.style, { width: `${d}px`, height: `${d}px`, margin: `${-d / 2}px 0 0 ${-d / 2}px` })
    el.style.translate = `${x}px ${y}px`
    document.body.append(el)
    dots.set(id, el)
  }
  const move = (id: string, x: number, y: number) => {
    const el = dots.get(id)
    if (el) el.style.translate = `${x}px ${y}px`
  }
  const up = (id: string) => {
    const el = dots.get(id)
    if (!el) return
    dots.delete(id)
    el.classList.add('touch-glow-out')
    el.addEventListener('animationend', () => el.remove(), { once: true })
  }

  // this listener is also what makes iOS Safari apply :active (the button press look in index.css)
  const lift = (e: TouchEvent) => { for (const t of e.changedTouches) up(`t${t.identifier}`) }
  addEventListener('touchstart', (e) => {
    for (const t of e.changedTouches) {
      down(`t${t.identifier}`, t.clientX, t.clientY, t.target)
      // touchend goes to the touched element even if it left the page meanwhile (e.g. swiping to the next
      // town remounts the screen on pointerup), and then never reaches window: listen on the element too
      t.target.addEventListener('touchend', lift as EventListener, opts)
      t.target.addEventListener('touchcancel', lift as EventListener, opts)
    }
  }, opts)
  addEventListener('touchmove', (e) => { for (const t of e.changedTouches) move(`t${t.identifier}`, t.clientX, t.clientY) }, opts)
  addEventListener('touchend', lift, opts)
  addEventListener('touchcancel', lift, opts)

  // PC: mouse only (touch / pen already come through the touch events above)
  addEventListener('pointerdown', (e) => e.pointerType === 'mouse' && e.button === 0 && down('m', e.clientX, e.clientY, e.target), opts)
  addEventListener('pointermove', (e) => e.pointerType === 'mouse' && move('m', e.clientX, e.clientY), opts)
  addEventListener('pointerup', (e) => e.pointerType === 'mouse' && up('m'), opts)
  addEventListener('pointercancel', (e) => e.pointerType === 'mouse' && up('m'), opts)
}
