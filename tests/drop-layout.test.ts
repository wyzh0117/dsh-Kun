import assert from 'node:assert/strict'
import test from 'node:test'
import { dropHit, dropLayout, type Rect } from '../src/client/drop-layout.js'

function box(left:number, top:number, width:number, height:number):Rect {
  return {left, top, right:left+width, bottom:top+height}
}

function clear(view:Rect, anchor:Rect, obstacles:Rect[], count:1|3=3) {
  const zones=dropLayout(view,anchor,obstacles,count)
  assert.ok(!zones.length || zones.length===count)
  const avoid=[anchor,...obstacles]
  for (const zone of zones) {
    const r=box(zone.left,zone.top,zone.width,zone.height)
    assert.ok(r.left>=view.left && r.right<=view.right && r.top>=view.top && r.bottom<=anchor.top)
    for (const other of avoid) assert.ok(r.left>=other.right || r.right<=other.left ||
      r.top>=other.bottom || r.bottom<=other.top,JSON.stringify({r,other}))
    avoid.push(r)
  }
  return zones
}

test('DSH open and prospective right sidebar reserve the same area above the native composer',()=>{
  for (const open of [false,true]) {
    const view=box(280,76,open?512:1160,854)
    const seat=open?box(296,696,473,234):box(327,718,774,212)
    const obstacles=[box(792,0,648,930),box(1125,88,300,74),box(327,800,774,100)]
    const zones=clear(view,seat,obstacles)
    assert.equal(zones.length,3)
    assert.equal(new Set(zones.map(r=>r.top)).size,1)
    assert.ok(zones.every(z=>z.left+z.width<=792))
  }
})

test('constrained panes wrap, stack or yield the entire drag to the native targets',()=>{
  for (const [width,rows] of [[640,1],[380,2],[196,3],[121,0]]) {
    const zones=clear(box(0,0,width,560),box(0,460,width,100),[])
    assert.equal(new Set(zones.map(z=>z.top)).size,rows)
  }
  assert.deepEqual(clear(box(0,0,320,280),box(0,184,320,96),[]),[])
  assert.deepEqual(clear(box(0,0,1200,580),box(140,470,800,110),[box(0,0,1200,580)]),[])
})

test('floating history has one independent target and column layouts do not overlap panels',()=>{
  const view=box(0,75,770,750)
  const anchor=box(60,635,650,180)
  const history=clear(view,anchor,[box(180,90,500,310)],1)
  assert.equal(history.length,1)
  for (let width=160;width<=800;width+=17) {
    for (const y of [90,190,345,510]) {
      clear(view,anchor,[box(770-width/4,75,width,760),box(0,y,width/2,132)])
    }
  }
})

test('release survives reflow only within the overlap of the same action',()=>{
  const visible={left:441,top:656,width:153,height:108}
  const point={clientX:518,clientY:710}
  for (const offset of [-4,0,4]) assert.equal(dropHit(visible,{...visible,top:656+offset},point),true)
  assert.equal(dropHit(visible,undefined,point),false)
  assert.equal(dropHit(undefined,visible,point),false)
  assert.equal(dropHit(visible,{...visible,top:496},point),false)
  assert.equal(dropHit(visible,{...visible,left:594},point),false)
  assert.equal(dropHit(visible,{...visible,left:445},{clientX:441,clientY:710}),false)
  assert.equal(dropHit(visible,{...visible,left:445},{clientX:594,clientY:710}),false)
  assert.equal(dropHit(visible,visible,{clientX:441,clientY:656}),true)
  assert.equal(dropHit(visible,visible,{clientX:441,clientY:764}),false)
})
