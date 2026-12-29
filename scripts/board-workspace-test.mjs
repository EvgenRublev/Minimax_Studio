// Offline regression suite. Uses only temporary storage and a tiny synthetic still.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
const require=createRequire(import.meta.url)
const {transformSync}=require('next/dist/build/swc')
const root=path.resolve(import.meta.dirname,'..')
const bin=path.join(root,'runtime/ffmpeg')
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'board-test-'))
const values=new Map(),modules=new Map()
globalThis.localStorage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)}
globalThis.window=new EventTarget()
window.localStorage=localStorage
globalThis.document={activeElement:null}
globalThis.requestAnimationFrame=fn=>fn()
function load(file){
  if(modules.has(file))return modules.get(file)
  const filename=path.join(root,'src',file+'.ts')
  const js=transformSync(fs.readFileSync(filename,'utf8'),{filename,jsc:{parser:{syntax:'typescript'},target:'es2022'},module:{type:'commonjs'}})
  const mod={exports:{}}
  const resolve=k=>{
    if(k==='@/lib/app-config')return {getAppConfig:()=>({outputDir:dir})}
    if(k==='@/lib/thumb')return {resolveFfmpeg:()=>path.join(bin,'ffmpeg.exe')}
    if(k==='@/lib/local-request-guard')return {localRequestGuard:()=>null}
    if(k==='next/server')return {NextResponse:Response}
    if(['@/lib/gen-store','@/lib/montage-target-store','./board-media'].includes(k))return {}
    if(k.startsWith('./'))return load(path.posix.join(path.posix.dirname(file),k))
    if(k.startsWith('@/'))return load(k.slice(2))
    return require(k)
  }
  new Function('exports','require','module',js.code??js)(mod.exports,resolve,mod)
  modules.set(file,mod.exports);return mod.exports
}
try{
  const {useBoardStore:board,visibleOnBoard,groupMembers,itemBounds,sortedItemIds}=load('lib/board-store'),w=load('lib/board-workspace')
  const {normalizeBoardDoc}=load('lib/board-doc'),get=board.getState,off=w.trackChanges()
  const media={source:'output',filename:'one.png',subfolder:''},other={...media,filename:'two.png'}
  const add=x=>get().addItem({type:'image',media,takes:[media,other],best:1,group:'group',x,y:50,width:120,height:90})
  const a=add(10),b=add(240),pair=()=>[get().items[a],get().items[b]]
  get().beginArrow(a);get().completeArrow(b)
  const arrow=get().selected[0]
  get().patchItem(arrow,{curved:true,label:'test'})
  const start=get().items[arrow].x1
  window.dispatchEvent(new Event('pointerdown'));get().moveBy([a],5,0);get().moveBy([a],9,0);window.dispatchEvent(new Event('pointerup'))
  assert.notEqual(get().items[arrow].x1,start);w.historyStep();assert.equal(pair()[0].x,10);w.historyStep(true);assert.equal(pair()[0].x,24)
  get().patchItem(a,{locked:true});get().moveBy([a],50,50);get().removeItems([a]);assert.equal(pair()[0].x,24)
  get().patchItem(a,{locked:false})
  const [c,d]=get().duplicate([a,b]);assert.notEqual(get().items[c].group,'group');assert.equal(get().items[c].group,get().items[d].group)
  get().lower([d,c]);assert.deepEqual(sortedItemIds(get().items).slice(0,2),[c,d])
  get().raise([d,c]);assert.deepEqual(sortedItemIds(get().items).slice(-2),[c,d])
  for(const mode of w.arrangements){const result=w.arrange(pair(),mode);assert.equal(result.length,2);assert.ok(result.every(i=>Number.isFinite(i.x+i.y+i.width+i.height)))}
  w.makeArea(pair(),'Scene');const area=get().selected[0];get().moveBy([area],20,30);assert.equal(pair()[0].x,44)
  get().patchItem(area,{locked:true})
  get().moveBy([a],5,5);get().setSize(a,40,40);get().patchItem(a,{x:0});get().removeItems([a])
  assert.equal(pair()[0].x,44);assert.equal(pair()[0].width,120);assert.deepEqual(w.arrange(pair(),'grid'),[])
  assert.equal(w.lockSelection(pair(),get().items).owner.id,area)
  const ops=load('lib/board-ops'),lockedDoc=normalizeBoardDoc(get())
  assert.equal(ops.moveBoardItems(lockedDoc,[a,area],50,20).items[a].x,44)
  assert.throws(()=>ops.patchBoardItem(lockedDoc,a,{width:4}),/закреплён/)
  assert.deepEqual(ops.removeBoardItems(lockedDoc,[a,area]).removed,[])
  get().patchItem(area,{locked:false,collapsed:true})
  assert.equal(itemBounds(get().items[area]).h,42);assert.equal(visibleOnBoard(get().items[arrow],get().items),false)
  get().patchItem(c,{group:'group'});assert.deepEqual(groupMembers(get().items[c],get().items),[c])
  const copies=get().duplicate([area]);assert.equal(copies.length,4);assert.deepEqual(get().selected,[copies[0]])
  const [box,ca,cb,connector]=copies.map(id=>get().items[id])
  const remote=ops.duplicateBoardItems(normalizeBoardDoc(get()),[area]);assert.equal(remote.created.length,copies.length)
  assert.deepEqual(remote.doc.selected,[remote.created[0]]);assert.equal(remote.doc.items[remote.created[1]].parent,remote.created[0])
  assert.equal(ops.moveBoardItems(remote.doc,[area,a],7,3).items[a].x,51)
  assert.equal(ca.parent,box.id);assert.equal(cb.parent,box.id);assert.equal(connector.fromId,ca.id);assert.equal(connector.toId,cb.id)
  w.focusItems([get().items[arrow]]);assert.equal(get().items[area].collapsed,false)
  get().patchItem(a,{locked:true});get().cutItems([area]);assert.ok(get().items[a]);assert.ok(!get().items[b])
  assert.ok(!get().clipboard.some(it=>it.id===a));assert.deepEqual(get().clipboard.map(it=>it.id),[area,b,arrow])
  w.historyStep();get().patchItem(a,{locked:false})
  get().removeItems([area]);assert.equal(pair()[0].parent,undefined)
  w.storyboard(pair());assert.equal(pair()[1].order,2)
  get().patchItem(b,{x:-100,y:110});w.storyboard(pair().reverse());assert.deepEqual(pair().sort(w.sequenceOrder).map(it=>it.id),[a,b])
  assert.equal(w.arrange(pair(),'spread').find(it=>it.id===b).y,110)
  get().patchItem(a,{prompt:'first'});w.chooseTake(a,1);assert.equal(pair()[0].prompt,undefined)
  get().patchItem(a,{prompt:'second'});w.chooseTake(a,0);assert.equal(pair()[0].prompt,'first')
  assert.equal(normalizeBoardDoc(get()).items[a].takes[1].draft,'second')
  w.separateTakes(pair()[0]);assert.equal(pair()[0].order,1);assert.equal(pair()[0].takes,undefined)
  const extra=get().selected.find(id=>id!==a);assert.equal(get().items[extra].prompt,'second');assert.equal(get().items[extra].order,undefined)
  w.historyStep();assert.ok(!get().items[extra]);assert.equal(pair()[0].takes.length,2)
  const map=load('lib/board-regen').mapSidecarToRegenParams,opts={mods:[],presetResolutions:new Set(),promptOverride:' edited '}
  assert.equal(map({params:{prompt:'old'}},opts).params.prompt,'edited');assert.equal(map({prompt:'old'},{...opts,promptOverride:''}).reason,'no-prompt')
  get().removeItems([a]);assert.equal(get().items[b].order,1);w.historyStep();assert.equal(pair()[1].order,2)
  board.setState({projectName:'Project A'});const restored=normalizeBoardDoc(get())
  assert.equal(restored.items[a].best,1);assert.equal(restored.items[arrow].curved,true);assert.equal(restored.projectName,'Project A')
  w.switchProject();assert.equal(Object.keys(get().items).length,0);assert.equal(w.useSteps.getState().undo,false)
  w.switchProject(get().projects[0]);assert.equal(get().projectName,'Project A');assert.equal(pair()[1].takes[1].filename,'two.png')
  await board.persist.rehydrate();assert.equal(pair()[1].order,2)
  get().patchItem(b,{duration:10});const oldId=get().projectId;w.switchProject(undefined,true)
  assert.notEqual(get().projectId,oldId);assert.equal(w.useSteps.getState().undo,false);w.historyStep();assert.equal(pair()[1].duration,10)
  get().patchItem(b,{duration:8});w.switchProject(get().projects[0]);assert.equal(pair()[1].duration,10);assert.equal(get().projectId,oldId);off()
  console.log('OK board: gestures, undo/redo, arrows, locks, groups, 8 layouts, frames, project persistence, takes')
  const image=execFileSync(path.join(bin,'ffmpeg.exe'),['-v','error','-f','lavfi','-i','color=size=64x48','-frames:v','1','-f','image2pipe','-c:v','png','pipe:1'])
  const {POST}=load('app/api/montage/still/route')
  const request=duration=>({nextUrl:new URL('http://localhost/?duration='+duration),headers:new Headers({'content-length':image.length}),arrayBuffer:()=>image})
  assert.equal((await POST(request(-1))).status,400)
  const result=await POST(request(1));assert.equal(result.status,200)
  const file=path.join(dir,(await result.json()).filename)
  const duration=Number(execFileSync(path.join(bin,'ffprobe.exe'),['-v','error','-show_entries','format=duration','-of','csv=p=0',file]))
  assert.ok(Math.abs(duration-1)<.05)
  const jpeg=execFileSync(path.join(bin,'ffmpeg.exe'),['-v','error','-i',file,'-vf','scale=1800:1280','-frames:v','1','-f','image2pipe','-c:v','mjpeg','pipe:1'])
  const pdf=load('components/h3/board/story-files').pdfPages([jpeg,jpeg])
  const body=Buffer.from(await pdf.arrayBuffer()).toString('latin1')
  assert.match(body,/\/Count 2/);assert.equal(body.indexOf('xref'),Number(body.match(/startxref\n(\d+)/)[1]))
  for(const [i,match] of [...body.matchAll(/(\d{10}) 00000 n /g)].entries())assert.ok(body.slice(Number(match[1])).startsWith(`${i+1} 0 obj`))
  console.log('OK exports: MP4 duration '+duration+'s, PDF pages and cross-reference offsets')
}finally{fs.rmSync(dir,{recursive:true,force:true})}
