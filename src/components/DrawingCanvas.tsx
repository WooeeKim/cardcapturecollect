import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { drawEnd, drawMove, drawStart } from '../lib/sound'
import FigureGuide from './FigureGuide'
import { framePoint, toLocal } from '../lib/frame'
import { setGlowSize } from '../lib/touchGlow'

// lasso: draw a loop around lines to pick them, then drag to move / drag a corner dot to resize (lines get thicker
// with it) / drag the dot above the box to turn them (labs account only)
export type Tool = 'pen' | 'highlighter' | 'eraser' | 'lasso'
// eraser kinds: pixel = rubs out what it touches (the usual), object = removes every line it touches, whole
export type EraseMode = 'pixel' | 'object'

type Point = { x: number; y: number }
type Stroke = { tool: Tool; color: string; size: number; points: Point[] }
// The whole card (paper) moves: scale s around its center, rotated r (rad), shifted (x, y) in host px.
// It may grow past the screen edges.
type View = { s: number; r: number; x: number; y: number }
// a box on the paper, in 0–1 fractions
type Box = { x0: number; y0: number; x1: number; y1: number }
// the lasso selection box: centre c (0–1 fractions), half width / height hw, hh and turn a (rad), in paper px so turning
// doesn't skew it (Figma 따뜻한컬러 drawing_올가미추가_사용시 1431:3309 / 1471:3021)
type Sel = { c: Point; hw: number; hh: number; a: number }
// the turn handle: a stem from the middle of the box's top edge, its dot this far above it (Figma Vector 630 + Ellipse 3)
const TURN_STEM = 20
// a lasso / object-eraser gesture in progress; `base` = the lines before it (restored if a second finger turns it into a zoom)
type Edit = { kind: 'lasso' | 'move' | 'scale' | 'turn' | 'objerase'; base: Stroke[]; start: Point; anchor?: Point; loop?: Point[]; last?: Point; geo?: Sel; changed: boolean }

export type DrawingCanvasHandle = {
  undo: () => void
  redo: () => void
  clear: () => void
  isEmpty: () => boolean
  strokeCount: () => number
  canUndo: () => boolean
  canRedo: () => boolean
  toBlob: () => Promise<Blob>
  resetView: () => void
}

type Props = {
  tool: Tool
  color: string
  size: number
  eraseMode?: EraseMode
  guide?: boolean
  onChange?: () => void
  // eyedropper: next touch reads the color under the finger instead of drawing
  picking?: boolean
  onPick?: (color: string) => void
  onZoom?: (zoomed: boolean) => void
  // usage log (admin → Stats): stroke / undo / redo / zoom, with what the stroke was like (never its points)
  onLog?: (event: string, data?: Record<string, unknown>) => void
  paperClassName?: string
  paper?: ReactNode // drawn under the guide and the strokes (the paper's look: fill + outline)
  children?: ReactNode // drawn on the paper (moves with it)
  ref?: Ref<DrawingCanvasHandle>
}

// No undo/redo in some designs, so gestures too: two-finger tap = undo, three-finger tap = redo.
// Two fingers spreading / turning / moving = zoom, tilt and move the card.
const TAP_MS = 300
const TAP_SLOP = 10
const MIN_SCALE = 0.5
const MAX_SCALE = 6
const IDENTITY: View = { s: 1, r: 0, x: 0, y: 0 }
const isHome = (v: View) => v.s === 1 && v.r === 0 && v.x === 0 && v.y === 0

// Fill (highlighter) strokes sit on their own layer under the pen lines, so filling never covers a line.
// The eraser cuts both layers. Opacity comes only from the color (100% = solid fill).
let fillLayer: HTMLCanvasElement | null = null
function paint(ctx: CanvasRenderingContext2D, strokes: Stroke[]) {
  const { width: w, height: h } = ctx.canvas
  fillLayer ??= document.createElement('canvas')
  if (fillLayer.width !== w || fillLayer.height !== h) {
    fillLayer.width = w
    fillLayer.height = h
  }
  const fill = fillLayer.getContext('2d')!
  strokeAll(fill, strokes.filter((s) => s.tool !== 'pen'))
  strokeAll(ctx, strokes.filter((s) => s.tool !== 'highlighter'))
  ctx.globalCompositeOperation = 'destination-over'
  ctx.drawImage(fillLayer, 0, 0)
  ctx.globalCompositeOperation = 'source-over'
}

function strokeAll(ctx: CanvasRenderingContext2D, strokes: Stroke[]) {
  const { width: w, height: h } = ctx.canvas
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, w, h)
  for (const s of strokes) drawStroke(ctx, s)
}

// A see-through stroke is drawn solid on a scratch canvas, then laid down once at its opacity.
// Safari cuts a line of more than 256 points into separate pieces (WebKit bug 223799), so a highlighter
// held for a few seconds came out as two strokes, darker where the pieces overlap. Drawn solid, the
// pieces merge invisibly; the opacity is applied once to the whole stroke.
let scratch: HTMLCanvasElement | null = null
const alphaOf = (color: string) => (/^#[0-9a-f]{8}$/i.test(color) ? parseInt(color.slice(7), 16) / 255 : 1)

function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke) {
  const alpha = s.tool === 'eraser' ? 1 : alphaOf(s.color)
  if (alpha >= 1) return tracePath(ctx, s, s.color, s.tool === 'eraser' ? 'destination-out' : 'source-over')
  const { width: w, height: h } = ctx.canvas
  scratch ??= document.createElement('canvas')
  if (scratch.width !== w || scratch.height !== h) {
    scratch.width = w
    scratch.height = h
  }
  // only the stroke's own box is cleared and copied, not the whole card
  const pad = lineWidth(s, w) / 2 + 2
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const p of s.points) {
    x0 = Math.min(x0, p.x * w); y0 = Math.min(y0, p.y * h); x1 = Math.max(x1, p.x * w); y1 = Math.max(y1, p.y * h)
  }
  const bx = Math.max(0, Math.floor(x0 - pad)), by = Math.max(0, Math.floor(y0 - pad))
  const bw = Math.min(w, Math.ceil(x1 + pad)) - bx, bh = Math.min(h, Math.ceil(y1 + pad)) - by
  if (bw <= 0 || bh <= 0) return
  const sc = scratch.getContext('2d')!
  sc.setTransform(1, 0, 0, 1, 0, 0)
  sc.clearRect(bx, by, bw, bh)
  tracePath(sc, s, s.color.slice(0, 7), 'source-over')
  ctx.globalAlpha = alpha
  ctx.drawImage(scratch, bx, by, bw, bh, bx, by, bw, bh)
  ctx.globalAlpha = 1
}

// pen lines at half the step size (thinnest = 1), fill 3×, eraser as is
const lineWidth = (s: Stroke, w: number) => s.size * (s.tool === 'highlighter' ? 3 : s.tool === 'pen' ? 0.5 : 1) * (w / 300)

function tracePath(ctx: CanvasRenderingContext2D, s: Stroke, color: string, op: GlobalCompositeOperation) {
  const { width: w, height: h } = ctx.canvas
  ctx.globalCompositeOperation = op
  ctx.strokeStyle = color
  ctx.lineWidth = lineWidth(s, w)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  s.points.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x * w, p.y * h) : ctx.lineTo(p.x * w, p.y * h)))
  if (s.points.length === 1) ctx.lineTo(s.points[0].x * w + 0.01, s.points[0].y * h)
  ctx.stroke()
  ctx.globalCompositeOperation = 'source-over'
}

// Backing store cap. Zoom × devicePixelRatio used to reach ~27M px (4300×6200 at 4× zoom on a 3× phone),
// and every finger move repainted every stroke at that size: lines showed up seconds late once zoomed.
const MAX_PIXELS = 4_000_000
const blank = () => document.createElement('canvas')

// Card-sized drawing paper. Points are stored as 0–1 fractions so the backing resolution can change.
export default function DrawingCanvas({ tool, color, size, eraseMode = 'pixel', guide = true, onChange, picking = false, onPick, onZoom, onLog, paperClassName = '', paper, children, ref }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const paperRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const strokes = useRef<Stroke[]>([])
  // history: the whole list of lines before each change (a new line, a move, an object erase), so every kind of change undoes
  const past = useRef<Stroke[][]>([])
  const future = useRef<Stroke[][]>([])
  const edit = useRef<Edit | null>(null)
  const sel = useRef<{ idx: Set<number>; geo: Sel } | null>(null)
  const [selBox, setSelBox] = useState<Sel | null>(null)
  const dirty = useRef(false) // the line layers need repainting at the next frame
  const current = useRef<Stroke | null>(null)
  const pointers = useRef(new Map<number, Point>()) // host px
  const gesture = useRef<{ maxTouches: number; startedAt: number; moved: boolean }>({ maxTouches: 0, startedAt: 0, moved: false })
  const view = useRef<View>(IDENTITY)
  // two fingers always zoom / tilt / move the card, also with a lasso selection (Figma note: the selection turns with its handle)
  const pinch = useRef<{ dist: number; angle: number; mid: Point; view: View } | null>(null)
  const res = useRef(1) // backing-store multiplier so zoomed lines stay sharp
  const zoomed = useRef(false)
  // finished strokes, kept painted: fills (+ erasers) and pen lines (+ erasers). A finger move only paints these
  // two images plus the stroke in progress, instead of every stroke again.
  const fillBase = useRef<HTMLCanvasElement>(null)
  const penBase = useRef<HTMLCanvasElement>(null)
  const frame = useRef(0)
  // latest props for the window listeners
  const live = useRef({ tool, color, size, eraseMode, onChange, onZoom, onLog })
  live.current = { tool, color, size, eraseMode, onChange, onZoom, onLog }

  // repaint the finished-stroke layers from scratch (undo / redo / clear / new size)
  function rebuild() {
    const canvas = canvasRef.current
    if (!canvas) return
    for (const ref of [fillBase, penBase]) {
      ref.current ??= blank()
      if (ref.current.width !== canvas.width || ref.current.height !== canvas.height) {
        ref.current.width = canvas.width
        ref.current.height = canvas.height
      }
    }
    strokeAll(fillBase.current!.getContext('2d')!, strokes.current.filter((s) => s.tool !== 'pen'))
    strokeAll(penBase.current!.getContext('2d')!, strokes.current.filter((s) => s.tool !== 'highlighter'))
  }

  // a finished stroke joins the layers on top of what's there (same order as painting everything again)
  function commitStroke(s: Stroke) {
    if (s.tool !== 'pen') drawStroke(fillBase.current!.getContext('2d')!, s)
    if (s.tool !== 'highlighter') drawStroke(penBase.current!.getContext('2d')!, s)
  }

  // fills under pen lines; the stroke in progress goes into its place (an eraser cuts both, so it cuts the result)
  function compose() {
    frame.current = 0
    const canvas = canvasRef.current
    if (!canvas || !fillBase.current || !penBase.current) return
    if (dirty.current) {
      dirty.current = false
      rebuild()
    }
    const ctx = canvas.getContext('2d')!
    const cur = current.current
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(fillBase.current, 0, 0)
    if (cur?.tool === 'highlighter') drawStroke(ctx, cur)
    ctx.drawImage(penBase.current, 0, 0)
    if (cur && cur.tool !== 'highlighter') drawStroke(ctx, cur)
    // the lasso loop being drawn: a thin dashed line (Figma drawing_올가미추가_사용시 Vector 625, dash 4 / 6)
    const loop = edit.current?.kind === 'lasso' ? edit.current.loop : null
    if (loop && loop.length > 1) {
      const k = canvas.width / (hostRef.current?.offsetWidth || canvas.width)
      ctx.save()
      ctx.setLineDash([4 * k, 6 * k])
      ctx.lineWidth = 1.5 * k
      ctx.strokeStyle = '#000'
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      loop.forEach((p, i) => (i ? ctx.lineTo(p.x * canvas.width, p.y * canvas.height) : ctx.moveTo(p.x * canvas.width, p.y * canvas.height)))
      ctx.stroke()
      ctx.restore()
    }
  }

  // at most one paint per screen frame, however many pointer moves arrive
  function redraw() {
    if (!frame.current) frame.current = requestAnimationFrame(compose)
  }

  function sizeCanvas() {
    const c = canvasRef.current!
    const area = c.clientWidth * c.clientHeight
    const k = Math.min(window.devicePixelRatio * res.current, area ? Math.sqrt(MAX_PIXELS / area) : 1)
    c.width = Math.round(c.clientWidth * k)
    c.height = Math.round(c.clientHeight * k)
    rebuild()
    compose()
  }

  function apply(animate = false) {
    const paper = paperRef.current!
    const { s, r, x, y } = view.current
    paper.style.transition = animate ? 'transform 0.3s var(--ease-spring)' : 'none'
    paper.style.transform = `translate(${x}px, ${y}px) rotate(${r}rad) scale(${s})`
    const z = !isHome(view.current)
    if (z !== zoomed.current) {
      zoomed.current = z
      live.current.onZoom?.(z)
    }
  }

  // sharper backing store once the gesture settles
  function settleResolution() {
    const want = Math.min(4, Math.max(1, Math.ceil(view.current.s)))
    if (want !== res.current) {
      res.current = want
      sizeCanvas()
    }
  }

  // host px → paper px (undo the card's move / tilt / zoom around its center)
  function toPaper(p: Point): Point {
    const host = hostRef.current!
    const cx = host.offsetWidth / 2
    const cy = host.offsetHeight / 2
    const { s, r, x, y } = view.current
    const dx = p.x - cx - x
    const dy = p.y - cy - y
    const cos = Math.cos(-r)
    const sin = Math.sin(-r)
    return { x: cx + (dx * cos - dy * sin) / s, y: cy + (dx * sin + dy * cos) / s }
  }
  const hostPoint = (e: { clientX: number; clientY: number }) => toLocal(e.clientX, e.clientY, hostRef.current!)
  const toFraction = (p: Point): Point => {
    const host = hostRef.current!
    const q = toPaper(p)
    return { x: q.x / host.offsetWidth, y: q.y / host.offsetHeight }
  }

  // keep the paper point under `from` (at `base`) under `to` after scaling to s and turning to r
  function moveTo(base: View, s: number, r: number, from: Point, to: Point) {
    const host = hostRef.current!
    const cx = host.offsetWidth / 2
    const cy = host.offsetHeight / 2
    const ns = Math.min(MAX_SCALE, Math.max(MIN_SCALE, s))
    // paper point under `from`, relative to the center
    const dx = from.x - cx - base.x
    const dy = from.y - cy - base.y
    const c0 = Math.cos(-base.r)
    const s0 = Math.sin(-base.r)
    const qx = (dx * c0 - dy * s0) / base.s
    const qy = (dx * s0 + dy * c0) / base.s
    const c1 = Math.cos(r)
    const s1 = Math.sin(r)
    view.current = { s: ns, r, x: to.x - cx - ns * (qx * c1 - qy * s1), y: to.y - cy - ns * (qx * s1 + qy * c1) }
    apply()
  }

  function pinchState() {
    const [a, b] = [...pointers.current.values()]
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), angle: Math.atan2(b.y - a.y, b.x - a.x), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
  }

  // nearly straight / nearly home snaps back
  function snap() {
    const v = { ...view.current }
    if (Math.abs(v.r) < (4 * Math.PI) / 180) v.r = 0
    if (v.r === 0 && Math.abs(v.s - 1) < 0.06 && Math.hypot(v.x, v.y) < 24) Object.assign(v, IDENTITY)
    view.current = v
    apply(true)
    settleResolution()
  }

  // ---------- lasso (pick, move, resize) and the object eraser ----------
  const hostSize = () => ({ w: hostRef.current?.offsetWidth || 1, h: hostRef.current?.offsetHeight || 1 })
  // a line's width as a fraction of the paper's width (same rule as lineWidth)
  const widthOf = (s: Stroke) => (s.size * (s.tool === 'highlighter' ? 3 : s.tool === 'pen' ? 0.5 : 1)) / 300
  function inLoop(p: Point, loop: Point[]) {
    let inside = false
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
      const a = loop[i]
      const b = loop[j]
      if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
    }
    return inside
  }
  function boxOf(idx: Set<number>, list = strokes.current): Box | null {
    const { w, h } = hostSize()
    let b: Box | null = null
    for (const i of idx) {
      const s = list[i]
      if (!s) continue
      const px = widthOf(s) / 2
      const py = (px * w) / h
      for (const p of s.points) {
        b = b ? { x0: Math.min(b.x0, p.x - px), y0: Math.min(b.y0, p.y - py), x1: Math.max(b.x1, p.x + px), y1: Math.max(b.y1, p.y + py) } : { x0: p.x - px, y0: p.y - py, x1: p.x + px, y1: p.y + py }
      }
    }
    return b
  }
  // axis-aligned box of the picked lines → a selection box (not turned)
  function geoOf(idx: Set<number>, list = strokes.current): Sel | null {
    const b = boxOf(idx, list)
    if (!b) return null
    const { w, h } = hostSize()
    return { c: { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }, hw: ((b.x1 - b.x0) * w) / 2, hh: ((b.y1 - b.y0) * h) / 2, a: 0 }
  }
  function select(next: { idx: Set<number>; geo: Sel } | null) {
    sel.current = next
    setSelBox(next ? { ...next.geo } : null)
  }
  function setGeo(geo: Sel) {
    if (!sel.current) return
    sel.current = { idx: sel.current.idx, geo }
    setSelBox({ ...geo })
  }
  // a paper point (fraction) in the box's own frame (paper px from its centre, turned back) and back
  function inSel(f: Point, g: Sel) {
    const { w, h } = hostSize()
    const dx = (f.x - g.c.x) * w
    const dy = (f.y - g.c.y) * h
    const cos = Math.cos(-g.a)
    const sin = Math.sin(-g.a)
    return { x: dx * cos - dy * sin, y: dx * sin + dy * cos }
  }
  function fromSel(l: Point, g: Sel): Point {
    const { w, h } = hostSize()
    const cos = Math.cos(g.a)
    const sin = Math.sin(g.a)
    return { x: g.c.x + (l.x * cos - l.y * sin) / w, y: g.c.y + (l.x * sin + l.y * cos) / h }
  }
  // which handle is under the finger, within a finger's reach on screen: the turn dot above the top edge's middle,
  // or a corner dot (top right, bottom left)
  function handleAt(f: Point, g: Sel): 'turn' | 'tr' | 'bl' | null {
    const l = inSel(f, g)
    const reach = 22 / view.current.s
    const near = (x: number, y: number) => Math.hypot(l.x - x, l.y - y) < reach
    return near(0, -g.hh - TURN_STEM) ? 'turn' : near(g.hw, -g.hh) ? 'tr' : near(-g.hw, g.hh) ? 'bl' : null
  }
  const inBox = (f: Point, g: Sel) => {
    const l = inSel(f, g)
    return Math.abs(l.x) <= g.hw && Math.abs(l.y) <= g.hh
  }
  // the picked lines with their points moved; `k` scales their thickness too (resize keeps the drawing's proportions)
  const moved = (list: Stroke[], idx: Set<number>, fn: (p: Point) => Point, k = 1) =>
    list.map((s, i) => (idx.has(i) ? { ...s, size: s.size * k, points: s.points.map(fn) } : s))
  function repaint() {
    dirty.current = true
    redraw()
  }
  // object eraser: every line (not eraser marks) passing within reach of the eraser's path from a to b goes, whole
  function eraseAlong(a: Point, b: Point) {
    const { w, h } = hostSize()
    const er = (live.current.size * w) / 300 / 2
    const steps = Math.max(1, Math.ceil(Math.hypot((b.x - a.x) * w, (b.y - a.y) * h) / 4))
    const samples = Array.from({ length: steps + 1 }, (_, i) => ({ x: (a.x + ((b.x - a.x) * i) / steps) * w, y: (a.y + ((b.y - a.y) * i) / steps) * h }))
    const segDist = (q: { x: number; y: number }, p0: Point, p1: Point) => {
      const ax = p0.x * w, ay = p0.y * h, bx = p1.x * w, by = p1.y * h
      const dx = bx - ax, dy = by - ay
      const t = dx || dy ? Math.max(0, Math.min(1, ((q.x - ax) * dx + (q.y - ay) * dy) / (dx * dx + dy * dy))) : 0
      return Math.hypot(q.x - (ax + dx * t), q.y - (ay + dy * t))
    }
    const keep = strokes.current.filter((s) => {
      if (s.tool === 'eraser') return true
      const reach = er + (widthOf(s) * w) / 2
      const pts = s.points.length === 1 ? [s.points[0], s.points[0]] : s.points
      for (const q of samples) for (let i = 1; i < pts.length; i++) if (segDist(q, pts[i - 1], pts[i]) <= reach) return false
      return true
    })
    if (keep.length !== strokes.current.length) {
      strokes.current = keep
      if (edit.current) edit.current.changed = true
      repaint()
    }
  }
  function startEdit(f: Point): boolean {
    const { tool, eraseMode: mode } = live.current
    if (tool === 'eraser' && mode === 'object') {
      edit.current = { kind: 'objerase', base: strokes.current.slice(), start: f, last: f, changed: false }
      drawStart('eraser')
      eraseAlong(f, f)
      return true
    }
    if (tool !== 'lasso') return false
    const s = sel.current
    if (s) {
      const g = s.geo
      const handle = handleAt(f, g)
      if (handle === 'turn') {
        edit.current = { kind: 'turn', base: strokes.current.slice(), start: f, geo: { ...g }, changed: false }
        return true
      }
      if (handle) {
        // resize around the opposite corner
        const anchor = fromSel(handle === 'tr' ? { x: -g.hw, y: g.hh } : { x: g.hw, y: -g.hh }, g)
        edit.current = { kind: 'scale', base: strokes.current.slice(), start: f, anchor, geo: { ...g }, changed: false }
        return true
      }
      if (inBox(f, g)) {
        edit.current = { kind: 'move', base: strokes.current.slice(), start: f, geo: { ...g }, changed: false }
        return true
      }
    }
    // a new loop; the old selection stays until this finger actually draws, and a tap without drawing just clears
    // it when the finger lifts (endEdit)
    edit.current = { kind: 'lasso', base: [], start: f, loop: [f], changed: false }
    return true
  }
  function moveEdit(f: Point) {
    const e = edit.current!
    const s = sel.current
    if (e.kind === 'lasso') {
      e.loop!.push(f)
      if (s) {
        const { w, h } = hostSize()
        if (Math.hypot((f.x - e.start.x) * w, (f.y - e.start.y) * h) * view.current.s > TAP_SLOP) select(null)
      }
      redraw()
    } else if (e.kind === 'objerase') {
      eraseAlong(e.last!, f)
      e.last = f
    } else if (s && e.kind === 'move') {
      const dx = f.x - e.start.x
      const dy = f.y - e.start.y
      strokes.current = moved(e.base, s.idx, (p) => ({ x: p.x + dx, y: p.y + dy }))
      e.changed = dx !== 0 || dy !== 0
      setGeo({ ...e.geo!, c: { x: e.geo!.c.x + dx, y: e.geo!.c.y + dy } })
      repaint()
    } else if (s && e.kind === 'scale') {
      const { w, h } = hostSize()
      const a = e.anchor!
      const d0 = Math.hypot((e.start.x - a.x) * w, (e.start.y - a.y) * h)
      const k = Math.max(0.1, Math.min(10, Math.hypot((f.x - a.x) * w, (f.y - a.y) * h) / (d0 || 1)))
      strokes.current = moved(e.base, s.idx, (p) => ({ x: a.x + (p.x - a.x) * k, y: a.y + (p.y - a.y) * k }), k)
      e.changed = k !== 1
      const g = e.geo!
      setGeo({ c: { x: a.x + (g.c.x - a.x) * k, y: a.y + (g.c.y - a.y) * k }, hw: g.hw * k, hh: g.hh * k, a: g.a })
      repaint()
    } else if (s && e.kind === 'turn') {
      // the turn handle: the picked lines and the box turn around the box's centre, following the finger
      const { w, h } = hostSize()
      const g = e.geo!
      const at = (p: Point) => Math.atan2((p.y - g.c.y) * h, (p.x - g.c.x) * w)
      const t = at(f) - at(e.start)
      rotatePicked(e.base, g.c, t)
      e.changed = t !== 0
      setGeo({ ...g, a: g.a + t })
    }
  }
  // turn the picked lines by `t` rad around `c`, in screen px so the paper's aspect doesn't skew them
  function rotatePicked(base: Stroke[], c: Point, t: number) {
    const s = sel.current
    if (!s) return
    const { w, h } = hostSize()
    const cos = Math.cos(t)
    const sin = Math.sin(t)
    strokes.current = moved(base, s.idx, (p) => {
      const dx = (p.x - c.x) * w
      const dy = (p.y - c.y) * h
      return { x: c.x + (dx * cos - dy * sin) / w, y: c.y + (dx * sin + dy * cos) / h }
    })
    repaint()
  }
  function endEdit() {
    const e = edit.current
    edit.current = null
    if (!e) return
    if (e.kind === 'lasso') {
      const loop = e.loop!
      const idx = new Set<number>()
      if (loop.length > 2) strokes.current.forEach((s, i) => s.tool !== 'eraser' && s.points.some((p) => inLoop(p, loop)) && idx.add(i))
      const geo = idx.size ? geoOf(idx) : null
      select(geo ? { idx, geo } : null)
      if (idx.size) live.current.onLog?.('lasso', { lines: idx.size })
      redraw()
      return
    }
    if (e.kind === 'objerase') drawEnd()
    if (!e.changed) return
    past.current.push(e.base)
    future.current = []
    live.current.onLog?.(e.kind === 'objerase' ? 'object_erase' : e.kind === 'move' ? 'lasso_move' : e.kind === 'turn' ? 'lasso_rotate' : 'lasso_scale', { n: strokes.current.length })
    live.current.onChange?.()
  }
  // a second finger joined: whatever the lasso / eraser did in this gesture is put back
  function cancelEdit() {
    const e = edit.current
    edit.current = null
    if (!e) return
    if (e.kind === 'objerase') drawEnd()
    if (e.kind !== 'lasso' && e.changed) {
      strokes.current = e.base
      if (e.geo) setGeo(e.geo)
      repaint()
    }
    redraw()
  }
  // eraser: the finger's glow is the eraser's size on screen (paper zoom and app frame scale included)
  useEffect(() => {
    if (tool !== 'eraser') return
    setGlowSize((target) => {
      const host = hostRef.current
      if (!host || !(target instanceof Node) || !canvasRef.current?.contains(target)) return null
      const a = framePoint(0, 0)
      const b = framePoint(100, 0)
      const frameK = 100 / (Math.hypot(b.x - a.x, b.y - a.y) || 100)
      return Math.max(6, ((live.current.size * host.offsetWidth) / 300) * view.current.s * frameK)
    })
    return () => setGlowSize(null)
  }, [tool])

  // leaving the lasso: drop the selection
  useEffect(() => {
    if (tool !== 'lasso' && sel.current) select(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool])

  // drawing sound: speed of the finger on the paper (lib/sound.ts loops pen / marker scratching)
  const lastAt = useRef<{ p: Point; t: number } | null>(null)
  useEffect(() => drawEnd, []) // leaving mid-stroke: no scratching left running
  function addPointer(id: number, p: Point, t: number) {
    pointers.current.set(id, p)
    if (pointers.current.size === 1) {
      gesture.current = { maxTouches: 1, startedAt: t, moved: false }
      const { tool, color, size } = live.current
      if (startEdit(toFraction(p))) {
        current.current = null
        redraw()
        return
      }
      if (tool === 'lasso') return
      current.current = { tool, color, size, points: [toFraction(p)] }
      drawStart(tool)
      lastAt.current = { p, t }
    } else {
      // another finger: drop the stroke in progress, it's a gesture
      gesture.current.maxTouches = Math.max(gesture.current.maxTouches, pointers.current.size)
      cancelEdit()
      current.current = null
      drawEnd()
      pinch.current = pointers.current.size === 2 ? { ...pinchState(), view: view.current } : null
    }
    redraw()
  }

  // move / up anywhere on screen (fingers may leave the paper while zooming)
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      // a second finger outside the paper still joins the gesture
      if (!pointers.current.size || paperRef.current!.contains(e.target as Node)) return
      addPointer(e.pointerId, hostPoint(e), e.timeStamp)
    }
    const onMove = (e: PointerEvent) => {
      if (!pointers.current.has(e.pointerId)) return
      pointers.current.set(e.pointerId, hostPoint(e))
      if (pinch.current && pointers.current.size === 2) {
        const start = pinch.current
        const { dist, angle, mid } = pinchState()
        let turn = angle - start.angle
        if (turn > Math.PI) turn -= 2 * Math.PI
        if (turn < -Math.PI) turn += 2 * Math.PI
        if (Math.abs(dist - start.dist) > TAP_SLOP || Math.hypot(mid.x - start.mid.x, mid.y - start.mid.y) > TAP_SLOP || Math.abs(turn) > 0.08) {
          gesture.current.moved = true
        }
        if (gesture.current.moved) moveTo(start.view, (start.view.s * dist) / start.dist, start.view.r + turn, start.mid, mid)
        return
      }
      if (edit.current && pointers.current.size === 1) return moveEdit(toFraction(hostPoint(e)))
      if (!current.current || pointers.current.size > 1) return
      const hp = hostPoint(e)
      current.current.points.push(toFraction(hp))
      const last = lastAt.current
      if (last && e.timeStamp > last.t) {
        const d = Math.hypot(hp.x - last.p.x, hp.y - last.p.y)
        drawMove((d * 1000) / (e.timeStamp - last.t), d)
      }
      lastAt.current = { p: hp, t: e.timeStamp }
      redraw()
    }
    const onUp = (e: PointerEvent) => {
      if (!pointers.current.has(e.pointerId)) return
      pointers.current.delete(e.pointerId)
      pinch.current = null
      drawEnd()
      if (e.type === 'pointercancel') {
        current.current = null
        cancelEdit()
        redraw()
      }
      if (pointers.current.size > 0) return
      const { maxTouches, startedAt, moved } = gesture.current
      if (maxTouches > 1) {
        if (!moved && e.timeStamp - startedAt < TAP_MS) (maxTouches === 2 ? undo : redo)('gesture')
        else if (moved) live.current.onLog?.('zoom', { scale: +view.current.s.toFixed(2) })
        snap()
        return
      }
      if (edit.current) return endEdit()
      if (!current.current) return
      const c = canvasRef.current!
      const pts = current.current.points
      let len = 0
      for (let i = 1; i < pts.length; i++) len += Math.hypot((pts[i].x - pts[i - 1].x) * c.clientWidth, (pts[i].y - pts[i - 1].y) * c.clientHeight)
      const { tool: t, color: col, size: sz } = current.current
      live.current.onLog?.('stroke', { tool: t, color: col, size: sz, points: pts.length, ms: Math.round(e.timeStamp - startedAt), len: Math.round(len), n: strokes.current.length + 1 })
      past.current.push(strokes.current.slice())
      strokes.current.push(current.current)
      commitStroke(current.current)
      future.current = []
      current.current = null
      redraw()
      live.current.onChange?.()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)

    const canvas = canvasRef.current!
    sizeCanvas()
    const observer = new ResizeObserver(sizeCanvas)
    observer.observe(canvas)

    // trackpad pinch (ctrl+wheel) zooms, shift+wheel tilts, plain wheel moves the card once zoomed
    const host = hostRef.current!
    const onWheel = (e: WheelEvent) => {
      const at = hostPoint(e)
      const v = view.current
      if (e.ctrlKey) {
        e.preventDefault()
        moveTo(v, v.s * Math.exp(-e.deltaY * 0.01), v.r, at, at)
      } else if (e.shiftKey) {
        e.preventDefault()
        moveTo(v, v.s, v.r + (e.deltaY || e.deltaX) * 0.003, at, at)
      } else if (!isHome(v)) {
        e.preventDefault()
        view.current = { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }
        apply()
      }
      clearTimeout(wheelTimer)
      wheelTimer = window.setTimeout(snap, 250)
    }
    let wheelTimer = 0
    host.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      observer.disconnect()
      host.removeEventListener('wheel', onWheel)
      clearTimeout(wheelTimer)
      cancelAnimationFrame(frame.current)
      frame.current = 0
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function undo(via: 'button' | 'gesture' = 'button') {
    const prev = past.current.pop()
    if (prev) {
      live.current.onLog?.('undo', { via, n: prev.length })
      future.current.push(strokes.current)
      strokes.current = prev
    }
    if (sel.current) select(null)
    rebuild()
    redraw()
    live.current.onChange?.()
  }

  function redo(via: 'button' | 'gesture' = 'button') {
    const next = future.current.pop()
    if (next) {
      live.current.onLog?.('redo', { via, n: next.length })
      past.current.push(strokes.current)
      strokes.current = next
    }
    if (sel.current) select(null)
    rebuild()
    redraw()
    live.current.onChange?.()
  }

  useImperativeHandle(ref, () => ({
    undo: () => undo(),
    redo: () => redo(),
    clear() {
      strokes.current = []
      past.current = []
      future.current = []
      select(null)
      view.current = IDENTITY
      apply()
      rebuild()
      redraw()
    },
    isEmpty: () => strokes.current.length === 0,
    strokeCount: () => strokes.current.length,
    canUndo: () => past.current.length > 0,
    canRedo: () => future.current.length > 0,
    resetView: () => {
      view.current = IDENTITY
      apply(true)
      settleResolution()
    },
    // whole drawing at the normal size, whatever the zoom
    toBlob: () => {
      const src = canvasRef.current!
      const out = document.createElement('canvas')
      out.width = Math.round(src.clientWidth * window.devicePixelRatio)
      out.height = Math.round(src.clientHeight * window.devicePixelRatio)
      paint(out.getContext('2d')!, strokes.current)
      return new Promise((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'))
    },
  }))

  return (
    <div ref={hostRef} className="relative size-full">
      <div ref={paperRef} className={`absolute inset-0 origin-center overflow-hidden ${paperClassName}`}>
        {paper}
        <div className={`pointer-events-none absolute inset-[9.2%_0] ${guide ? '' : 'hidden'}`}>
          <FigureGuide />
        </div>
        {children}
        <canvas
          ref={canvasRef}
          className={`relative block size-full touch-none ${picking ? 'cursor-crosshair' : ''}`}
          onPointerDown={(e) => {
            const p = hostPoint(e)
            if (picking) {
              const c = e.currentTarget
              const q = toPaper(p)
              const k = c.width / c.clientWidth
              const [r, g, b, a] = c.getContext('2d')!.getImageData(Math.round(q.x * k), Math.round(q.y * k), 1, 1).data
              // empty paper reads as white
              const mix = (v: number) => Math.round(v * (a / 255) + 255 * (1 - a / 255)).toString(16).padStart(2, '0')
              onPick?.(`#${mix(r)}${mix(g)}${mix(b)}`)
              return
            }
            try {
              e.currentTarget.setPointerCapture(e.pointerId)
            } catch {
              // pointer already gone: drawing still works
            }
            addPointer(e.pointerId, p, e.timeStamp)
          }}
        />
        {/* lasso selection (Figma 따뜻한컬러 drawing_올가미추가_사용시 1431:3309 / 1471:3021): the box turns with the lines.
            Drag inside = move, a corner dot (top right / bottom left) = resize, the dot on the stem above the top edge = turn.
            Two fingers stay the card's zoom. */}
        {selBox && (
          <div
            className="pointer-events-none absolute border-[1.5px] border-black"
            style={{
              left: `calc(${selBox.c.x * 100}% - ${selBox.hw}px)`,
              top: `calc(${selBox.c.y * 100}% - ${selBox.hh}px)`,
              width: selBox.hw * 2,
              height: selBox.hh * 2,
              transform: `rotate(${selBox.a}rad)`,
            }}
          >
            <span className="absolute -top-[5px] -right-[5px] size-[8px] rounded-full bg-black" />
            <span className="absolute -bottom-[5px] -left-[5px] size-[8px] rounded-full bg-black" />
            <span className="absolute left-1/2 w-0 -translate-x-1/2 border-l-[1.5px] border-black" style={{ top: -TURN_STEM, height: TURN_STEM }} />
            <span className="absolute left-1/2 size-[8px] -translate-x-1/2 rounded-full bg-black" style={{ top: -TURN_STEM - 4 }} />
          </div>
        )}
      </div>
    </div>
  )
}
