import type { DropZoneRect } from '@deepseek-ai/dsh-client-ui-primitives/client'

export type Rect = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>

// One DSH card includes the native 8px inset, dashed frame, label and glyph.
// Leave room for the six-character reply label at the host's secondary size.
const minimum = 144
const height = 108
const gap = 6

export function dropLayout(view: Rect, composer: Rect, obstacles: Rect[], count: 1 | 3): DropZoneRect[] {
  const left = Math.ceil(view.left) + gap
  const right = Math.floor(view.right) - gap
  const bottom = Math.floor(Math.min(view.bottom, composer.top)) - gap
  const center = (composer.left + composer.right) / 2
  const blocks = obstacles.filter(r => r.left < right && r.right > left && r.top < bottom &&
    r.bottom > view.top && r.right > r.left && r.bottom > r.top)
  // A stack can sit directly over the composer or just above a blocking pane.
  const limits = [...new Set([bottom, ...blocks.map(r=>Math.floor(r.top)-gap)])].sort((a,b)=>b-a)
  for (const end of limits) for (let columns=count; columns>0; columns--) {
    const rows = Math.ceil(count / columns)
    const top = end - rows * height
    if (top < view.top + gap) continue
    let free = [{start:left, end:right}]
    for (const box of blocks) {
      if (box.bottom <= top || box.top >= end) continue
      free = free.flatMap(span => box.left >= span.end || box.right <= span.start ? [span] : [
        {start:span.start, end:Math.floor(box.left)-gap},
        {start:Math.ceil(box.right)+gap, end:span.end},
      ]).filter(span=>span.end-span.start >= minimum * columns)
    }
    const best = free.filter(span=>span.end-span.start >= minimum * columns)
      .sort((a,b)=>Math.abs(a.start+a.end-2*center)-Math.abs(b.start+b.end-2*center))[0]
    if (!best) continue
    const width = Math.min(204,Math.floor((best.end-best.start)/columns))
    const start = Math.max(best.start,Math.min(best.end-width*columns,Math.round(center-width*columns/2)))
    return Array.from({length:count},(_,i)=>({
      left:start + (i % columns) * width, top:top + Math.floor(i/columns) * height, width, height,
    }))
  }
  return []
}

// The rendered card can be one animation frame behind a moving panel.
// Only accept points shared by the old and live bounds of this same action.
export function dropHit(visible: DropZoneRect | undefined, current: DropZoneRect | undefined,
  {clientX:x,clientY:y}: Pick<DragEvent,'clientX'|'clientY'>) {
  const contains = (r: DropZoneRect | undefined) => !!r && x>=r.left && x<r.left+r.width && y>=r.top && y<r.top+r.height
  return contains(visible) && contains(current)
}
