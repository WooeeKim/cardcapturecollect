import { useEffect, useRef, useState } from 'react'
import { moodOf } from '../lib/moods'
import { sfx } from '../lib/sound'
import { TONES } from '../lib/store'
import { who, type Item } from './data'

// 광장 마을뷰: everyone's drawings walking around one big town, like the app's main screen
// (same two-band sky/ground, mood pace, bobbing walk, farther = smaller). Click someone to open their card;
// press and drag (or hold) to pick them up by the head, shake them around and throw them (like MainScreen).
const SKY = 0.42 // horizon height ratio
const CHAR = 110 // character height at the front row (px)

// pick up & throw: same feel as MainScreen's, tuned for this box (no camera, px = world px)
const HOLD_MS = 350 // hold this long without moving = pick up
const TAP = 6 // moved more than this before letting go = pick up instead of open
const GRAV = 2400
const HEAVY = 1.8
const HAND_PULL = 0.7
const SWING_DAMP = 2.6
const MAX_SWING = 1.05
const KICK = 36
const LIFT = 46
const THROW_GRAV = 3400
const THROW_SPEED = 0.6
const MAX_THROW = 1900

// gu/gv = gripped point in the character's box (feet = 0,0); it sits at (px, py) and the body turns by `a` around it.
// sx/sy = the spot on the ground under it, z = height above that spot
type Grab = {
  phase: 'held' | 'air' | 'land'
  gu: number
  gv: number
  px: number
  py: number
  fx: number
  fy: number
  vx: number
  vy: number
  a: number
  w: number
  sx: number
  sy: number
  z: number
  vz: number
  kick: number
}
type Walker = { key: string; x: number; y: number; tx: number; ty: number; wait: number; dir: 1 | -1; g?: Grab }
const keyOf = (i: Item) => `${i.owner.user_id}:${i.card.id}`

export function PlazaTown({ items, onOpen }: { items: Item[]; onOpen: (i: Item) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const els = useRef(new Map<string, HTMLDivElement>())
  const shadows = useRef(new Map<string, HTMLDivElement>())
  const walkers = useRef(new Map<string, Walker>())
  const [size, setSize] = useState({ w: 0, h: 0 })
  const tone = TONES[0]

  useEffect(() => {
    const el = box.current!
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    read()
    const o = new ResizeObserver(read)
    o.observe(el)
    return () => o.disconnect()
  }, [])

  const { w: W, h: H } = size
  const top = H * SKY
  const spot = () => ({ x: 50 + Math.random() * Math.max(1, W - 100), y: top + 30 + Math.random() * Math.max(1, H - top - 50) })
  const depth = (y: number) => 0.6 + 0.5 * Math.max(0, Math.min(1, (y - top) / Math.max(1, H - top)))
  const groundClamp = (y: number) => Math.min(H - 12, Math.max(top + 12, y))
  // lowest point of the hanging body below the grip
  const hang = (g: Grab, k: number) => Math.max(-g.gv, CHAR + g.gv) * k

  // keep walkers in step with the shown items (filter changes): new ones spawn spread out, old ones keep walking
  useEffect(() => {
    if (!W) return
    const next = new Map<string, Walker>()
    items.forEach((it, i) => {
      const k = keyOf(it)
      const old = walkers.current.get(k)
      if (old) return next.set(k, old)
      const p = spot()
      const x = ((i + 0.5) / Math.max(1, items.length)) * (W - 100) + 50
      next.set(k, { key: k, x, y: p.y, tx: p.x, ty: p.y, wait: Math.random() * 2, dir: 1 })
    })
    walkers.current = next
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, W, H])

  useEffect(() => {
    if (!W) return
    const pace = new Map(items.map((i) => [keyOf(i), moodOf(i.card.mood).pace]))
    let raf = 0
    let t = 0
    let last = performance.now()
    const loop = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      t += dt
      for (const w of walkers.current.values()) {
        if (w.g) {
          stepGrab(w, w.g, dt, t)
          continue
        }
        if (w.wait > 0) w.wait -= dt
        else {
          const dx = w.tx - w.x
          const dy = w.ty - w.y
          const d = Math.hypot(dx, dy)
          if (d < 2) {
            w.wait = 1 + Math.random() * 3
            const p = spot()
            w.tx = p.x
            w.ty = p.y
          } else {
            const step = Math.min(d, (600 / (pace.get(w.key) ?? 22)) * dt)
            w.x += (dx / d) * step
            w.y += (dy / d) * step
            if (Math.abs(dx) > 1) w.dir = dx > 0 ? 1 : -1
          }
        }
        const el = els.current.get(w.key)
        if (el) {
          el.style.transform = `translate(${w.x}px, ${w.y}px) scale(${depth(w.y)})`
          el.style.zIndex = String(Math.round(w.y)) // kept inside the town box (`isolate`), so the card popup stays on top
          ;(el.firstElementChild as HTMLElement).style.scale = `${w.dir} 1`
          el.classList.toggle('walking', w.wait <= 0)
        }
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, W, H])

  // ---- picked-up / thrown character: a pendulum hanging from the gripped point (MainScreen stepGrab) ----
  function stepGrab(w: Walker, g: Grab, dt: number, t: number) {
    const k = depth(g.sy)
    if (g.phase === 'held') {
      const ease = 1 - Math.exp(-30 * dt)
      const nx = g.px + (g.fx - g.px) * ease
      const ny = g.py + (g.fy - g.py) * ease
      const ovx = g.vx
      const ovy = g.vy
      g.vx += ((nx - g.px) / dt - g.vx) * 0.35
      g.vy += ((ny - g.py) / dt - g.vy) * 0.35
      const ax = HAND_PULL * Math.max(-8000, Math.min(8000, (g.vx - ovx) / dt))
      const ay = HAND_PULL * Math.max(-8000, Math.min(8000, (g.vy - ovy) / dt))
      g.px = nx
      g.py = ny
      const rx = -g.gu * k
      const ry = (-CHAR * 0.5 - g.gv) * k
      const L = Math.max(40, Math.hypot(rx, ry)) * HEAVY
      const th = Math.atan2(ry, rx) + g.a
      let alpha = (ax * Math.sin(th) + (GRAV - ay) * Math.cos(th)) / L - SWING_DAMP * g.w
      const rest = Math.PI / 2 - Math.atan2(ry, rx)
      const off = Math.atan2(Math.sin(g.a - rest), Math.cos(g.a - rest))
      if (Math.abs(off) > MAX_SWING) alpha -= Math.sign(off) * (Math.abs(off) - MAX_SWING) * 120 + g.w * 6
      g.kick -= dt
      if (g.kick <= 0) {
        g.kick = 0.15 + Math.random() * 0.3
        alpha += (Math.random() - 0.5) * 2 * KICK
      }
      g.w += alpha * dt
      g.a += g.w * dt
      g.sy = groundClamp(g.py + hang(g, k) + LIFT)
      g.sx = g.px
      g.z = g.sy - g.py - hang(g, k)
    } else if (g.phase === 'air') {
      g.sx += g.vx * dt
      g.vz -= THROW_GRAV * dt
      g.z += g.vz * dt
      g.a += g.w * dt
      g.w *= Math.exp(-3 * dt)
      const lo = 30
      const hi = W - 30
      if (g.sx < lo || g.sx > hi) {
        g.sx = Math.min(hi, Math.max(lo, g.sx))
        g.vx *= -0.5
      }
      if (g.z <= 0 && g.vz < 0) {
        g.z = 0
        if (g.vz < -520) {
          g.vz *= -0.35
          g.vx *= 0.6
          g.w = g.w * 0.4 + (Math.random() - 0.5) * 1.2
          sfx.bounce()
        } else {
          // land: turn around the feet from now on, then stand back up where they came down
          const c = Math.cos(g.a)
          const s = Math.sin(g.a)
          const ux = -g.gu * k
          const uy = -g.gv * k
          g.px += ux * c - uy * s
          g.py += ux * s + uy * c
          g.gu = 0
          g.gv = 0
          g.sx = Math.min(hi, Math.max(lo, g.px))
          g.a = Math.atan2(Math.sin(g.a), Math.cos(g.a))
          g.w = 0
          g.phase = 'land'
          sfx.land()
        }
      }
      if (g.phase === 'air') {
        g.px = g.sx
        g.py = g.sy - hang(g, k) - g.z
      }
    } else {
      const ease = 1 - Math.exp(-14 * dt)
      g.px += (g.sx - g.px) * ease
      g.py += (g.sy - g.py) * ease
      g.w += (-g.a * 140 - g.w * 13) * dt
      g.a += g.w * dt
      if (Math.abs(g.a) < 0.02 && Math.abs(g.w) < 0.3 && Math.hypot(g.sx - g.px, g.sy - g.py) < 1) {
        w.x = g.sx
        w.y = g.sy
        w.g = undefined
        w.wait = 0.8 + Math.random() * 1.5
        const el = els.current.get(w.key)
        if (el) {
          el.classList.remove('held')
          ;(el.firstElementChild as HTMLElement).style.rotate = ''
        }
        shadows.current.get(w.key)?.style.setProperty('opacity', '0')
        return
      }
    }
    w.x = g.sx
    w.y = g.sy
    const el = els.current.get(w.key)
    if (el) {
      el.style.transform = `translate(${g.px}px, ${g.py}px) rotate(${g.a}rad) scale(${k}) translate(${-g.gu}px, ${-g.gv}px)`
      el.style.zIndex = g.phase === 'held' ? '100000' : String(Math.round(g.sy) + 1)
      ;(el.firstElementChild as HTMLElement).style.rotate = g.phase === 'held' ? `${Math.sin(t * 23) * 5}deg` : ''
    }
    const sh = shadows.current.get(w.key)
    if (sh) {
      const mu = -g.gu * k
      const mv = (-CHAR * 0.5 - g.gv) * k
      const mx = g.px + mu * Math.cos(g.a) - mv * Math.sin(g.a)
      sh.style.transform = `translate(${mx}px, ${g.sy}px) scale(${k * Math.max(0.45, 1 - g.z / 400)})`
      sh.style.opacity = String(Math.max(0.15, 0.5 - g.z / 600))
      sh.style.zIndex = String(Math.round(g.sy))
    }
  }

  // top of the head in the character's box (feet = 0,0): the topmost drawn pixels of the trimmed drawing
  const heads = useRef(new Map<string, { u: number; v: number }>())
  function headOf(key: string, dir: 1 | -1) {
    let h = heads.current.get(key)
    const img = els.current.get(key)?.querySelector('img')
    if (!h && img?.naturalWidth) {
      const sc = Math.min((CHAR * 0.8) / img.naturalWidth, CHAR / img.naturalHeight)
      const dw = img.naturalWidth * sc
      const dh = img.naturalHeight * sc
      h = { u: 0, v: -dh }
      try {
        const cw = 48
        const ch = Math.max(1, Math.round((cw * img.naturalHeight) / img.naturalWidth))
        const c = document.createElement('canvas')
        c.width = cw
        c.height = ch
        const ctx = c.getContext('2d')!
        ctx.drawImage(img, 0, 0, cw, ch)
        const { data } = ctx.getImageData(0, 0, cw, ch)
        for (let y = 0; y < ch; y++) {
          let sum = 0
          let n = 0
          for (let x = 0; x < cw; x++) if (data[(y * cw + x) * 4 + 3] > 40) (sum += x), n++
          if (n) {
            h = { u: -dw / 2 + ((sum / n + 0.5) / cw) * dw, v: -dh + (y / ch) * dh }
            break
          }
        }
      } catch {
        /* unreadable (cross-origin) image: middle of the top edge */
      }
      heads.current.set(key, h)
    }
    h ??= { u: 0, v: -CHAR }
    return { u: h.u * dir, v: h.v }
  }

  function pickUp(key: string, fx: number, fy: number) {
    const w = walkers.current.get(key)
    if (!w || w.g) return false
    const k = depth(w.y)
    const { u: gu, v: gv } = headOf(key, w.dir)
    w.g = { phase: 'held', gu, gv, px: w.x + gu * k, py: w.y + gv * k, fx, fy, vx: 0, vy: 0, a: 0, w: 0, sx: w.x, sy: w.y, z: 0, vz: 0, kick: 0.05 }
    els.current.get(key)?.classList.add('held')
    return true
  }
  function throwHeld(key: string) {
    const g = walkers.current.get(key)?.g
    if (!g || g.phase !== 'held') return
    const cap = (v: number) => Math.max(-MAX_THROW, Math.min(MAX_THROW, v))
    g.vx = cap(g.vx * THROW_SPEED)
    g.vz = cap(-g.vy * THROW_SPEED)
    sfx.fly(Math.hypot(g.vx, g.vz))
    g.vy = 0
    g.phase = 'air'
    els.current.get(key)?.classList.remove('held')
  }

  // ---- pointer: click = open, drag / hold = pick up, let go = throw ----
  const press = useRef<{ id: number; key: string; start: { x: number; y: number }; grabbed: boolean } | null>(null)
  const holdTimer = useRef<number | null>(null)
  const last = useRef({ x: 0, y: 0 })
  const cancelHold = () => {
    if (holdTimer.current !== null) clearTimeout(holdTimer.current)
    holdTimer.current = null
  }
  useEffect(() => cancelHold, [])
  const local = (e: React.PointerEvent) => {
    const r = box.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  function grab() {
    const p = press.current
    if (!p || p.grabbed) return
    cancelHold()
    p.grabbed = pickUp(p.key, last.current.x, last.current.y)
  }

  function onDown(e: React.PointerEvent) {
    if (press.current || e.button !== 0) return
    const key = (e.target as HTMLElement).closest<HTMLElement>('[data-walker]')?.dataset.walker
    if (!key || walkers.current.get(key)?.g) return
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* pointer already gone */
    }
    const p = local(e)
    last.current = p
    press.current = { id: e.pointerId, key, start: p, grabbed: false }
    cancelHold()
    holdTimer.current = window.setTimeout(grab, HOLD_MS)
  }
  function onMove(e: React.PointerEvent) {
    const p = press.current
    if (!p || p.id !== e.pointerId) return
    const at = local(e)
    last.current = at
    if (!p.grabbed && Math.hypot(at.x - p.start.x, at.y - p.start.y) > TAP) grab()
    const g = p.grabbed && walkers.current.get(p.key)?.g
    if (g) {
      g.fx = at.x
      g.fy = at.y
    }
  }
  function onUp(e: React.PointerEvent) {
    const p = press.current
    if (!p || p.id !== e.pointerId) return
    press.current = null
    cancelHold()
    if (p.grabbed) return throwHeld(p.key)
    if (e.type !== 'pointerup') return
    const it = items.find((i) => keyOf(i) === p.key)
    if (it) onOpen(it)
  }

  return (
    <div
      ref={box}
      className="relative isolate h-[min(640px,70vh)] w-full touch-none overflow-hidden rounded-xl select-none"
      style={{ background: tone.sky }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      <div className="absolute inset-x-0 bottom-0" style={{ top: `${SKY * 100}%`, background: tone.ground }} />
      {W > 0 &&
        items.map((it) => {
          const k = keyOf(it)
          return (
            <div
              key={`${k}:shadow`}
              ref={(el) => {
                if (el) shadows.current.set(k, el)
                else shadows.current.delete(k)
              }}
              className="pointer-events-none absolute top-0 left-0 h-3 w-14 rounded-[50%] bg-black/25 opacity-0"
              style={{ marginLeft: -28, marginTop: -6 }}
            />
          )
        })}
      {W > 0 &&
        items.map((it) => {
          const k = keyOf(it)
          const m = moodOf(it.card.mood)
          return (
            <div
              key={k}
              data-walker={k}
              ref={(el) => {
                if (el) els.current.set(k, el)
                else els.current.delete(k)
              }}
              className="walker group absolute top-0 left-0 origin-bottom cursor-grab active:cursor-grabbing"
              style={{ width: CHAR * 0.8, height: CHAR, marginLeft: -CHAR * 0.4, marginTop: -CHAR }}
              title={`${who(it.owner)} · ${it.card.mood || 'no mood'}${it.card.nickname ? ` · ${it.card.nickname}` : ''} — click to open, drag to pick up`}
            >
              <div className="size-full">
                <img src={it.card.image} alt={it.card.nickname || 'drawing'} draggable={false} className="bob size-full object-contain object-bottom" style={{ animationDuration: `${m.step}s` }} />
              </div>
              <span className="pointer-events-none absolute top-full left-1/2 mt-0.5 max-w-[120px] -translate-x-1/2 truncate rounded-full bg-white/80 px-2 text-[11px] text-neutral-700 opacity-70 group-hover:opacity-100 group-[.held]:hidden">
                {who(it.owner)}
              </span>
            </div>
          )
        })}
      {items.length === 0 && <p className="absolute inset-0 flex items-center justify-center text-neutral-500">No drawings yet.</p>}
    </div>
  )
}
