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
let writes=0
globalThis.localStorage={getItem:k=>values.get(k)??null,setItem:(k,v)=>{writes++;values.set(k,v)},removeItem:k=>values.delete(k)}
globalThis.window=new EventTarget()
window.localStorage=localStorage
globalThis.document=Object.assign(new EventTarget(),{activeElement:null,hidden:false})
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
    if(k==='@/lib/i18n')return {t:key=>key}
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
  const layoutFor=load('lib/board-rules').createBoardLayout()
  const checkLayout=(items=get().items)=>{
    const expected=sortedItemIds(items).filter(id=>visibleOnBoard(items[id],items)).map(id=>({id,bounds:itemBounds(items[id])}))
    assert.deepEqual(layoutFor(items),expected)
  }
  checkLayout({})
  const first={id:'first',type:'note',x:-50,y:100,width:20,height:60,z:1,createdAt:100}
  const second={...first,id:'second',x:12}
  checkLayout({first,second});checkLayout({second,first})
  checkLayout({second,first:{...first,createdAt:90}})
  checkLayout({second,first:{...first,z:5}})
  checkLayout({first,third:{...second,id:'third'}})
  checkLayout({})
  const media={source:'output',filename:'one.png',subfolder:''},other={...media,filename:'two.png'}
  const add=x=>get().addItem({type:'image',media,takes:[media,other],best:1,group:'group',x,y:50,width:120,height:90})
  const a=add(10),b=add(240),pair=()=>[get().items[a],get().items[b]]
  get().beginArrow(a);get().completeArrow(b)
  const arrow=get().selected[0]
  get().patchItem(arrow,{curved:true,label:'test'})
  const start=get().items[arrow].x1
  checkLayout()
  window.dispatchEvent(new Event('pointerdown'));get().moveBy([a],5,0);get().moveBy([a],9,0);window.dispatchEvent(new Event('pointerup'))
  assert.notEqual(get().items[arrow].x1,start);w.historyStep();assert.equal(pair()[0].x,10);w.historyStep(true);assert.equal(pair()[0].x,24)
  checkLayout()
  get().patchItem(a,{locked:true});get().moveBy([a],50,50);get().removeItems([a]);assert.equal(pair()[0].x,24)
  get().patchItem(a,{locked:false})
  const [c,d]=get().duplicate([a,b]);assert.notEqual(get().items[c].group,'group');assert.equal(get().items[c].group,get().items[d].group)
  get().lower([d,c]);assert.deepEqual(sortedItemIds(get().items).slice(0,2),[c,d])
  checkLayout()
  get().raise([d,c]);assert.deepEqual(sortedItemIds(get().items).slice(-2),[c,d])
  checkLayout()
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
  checkLayout()
  assert.equal(itemBounds(get().items[area]).h,42);assert.equal(visibleOnBoard(get().items[arrow],get().items),false)
  get().patchItem(c,{group:'group'});assert.deepEqual(groupMembers(get().items[c],get().items),[c])
  const copies=get().duplicate([area]);assert.equal(copies.length,4);assert.deepEqual(get().selected,[copies[0]])
  const [box,ca,cb,connector]=copies.map(id=>get().items[id])
  const remote=ops.duplicateBoardItems(normalizeBoardDoc(get()),[area]);assert.equal(remote.created.length,copies.length)
  assert.deepEqual(remote.doc.selected,[remote.created[0]]);assert.equal(remote.doc.items[remote.created[1]].parent,remote.created[0])
  assert.equal(ops.moveBoardItems(remote.doc,[area,a],7,3).items[a].x,51)
  assert.equal(ca.parent,box.id);assert.equal(cb.parent,box.id);assert.equal(connector.fromId,ca.id);assert.equal(connector.toId,cb.id)
  w.focusItems([get().items[arrow]]);assert.equal(get().items[area].collapsed,false)
  checkLayout()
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
  const saved=()=>JSON.parse(values.get('h3-board')).state
  const before=writes
  const original=get().viewport
  for(let i=0;i<60;i++){
    get().panView(2,-1);get().setSnapGuides([]);get().setSelection([b])
  }
  assert.equal(writes,before)
  window.dispatchEvent(new Event('pagehide'))
  assert.equal(writes,before+1)
  assert.deepEqual(saved().viewport,{...original,x:original.x+120,y:original.y-60})
  assert.deepEqual(saved().targetViewport,saved().viewport)
  get().copyItems([b]);assert.ok(get().clipboard.length)
  get().setPanMode(true);get().clearSelection();get().setContainer(1400,800)
  window.dispatchEvent(new Event('pagehide'));assert.equal(writes,before+1)
  get().panView(4,2);document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));document.hidden=false
  assert.equal(writes,before+2);assert.deepEqual(saved().viewport,get().viewport)
  for(const key of ['clipboard','selected','snapGuides','container','panMode'])assert.ok(!(key in saved()))
  get().panView(5,-3);const latest=get().viewport
  w.switchProject();assert.deepEqual(saved().projects[0].viewport,latest)
  window.dispatchEvent(new Event('pagehide'));assert.equal(saved().projectId,get().projectId)
  w.switchProject(get().projects[0]);get().panView(1,1);const pending=get().viewport
  await board.persist.rehydrate();assert.deepEqual(get().viewport,pending)
  get().panView(1,1);board.persist.clearStorage();window.dispatchEvent(new Event('pagehide'))
  assert.equal(values.has('h3-board'),false)
  console.log('OK board: 60 pans → 1 write, transient state ignored, hide/switch/rehydrate/clear')
  // Считаем обходы документа до и после паузы. Сеть и пользовательский
  // localStorage не используются, сервер возвращает ровно присланный снимок.
  const docs=load('lib/board-doc'),sent=[]
  let snapshots=0
  modules.set('lib/board-doc',{...docs,boardDocFromPartial(input){snapshots++;return docs.boardDocFromPartial(input)}})
  modules.set('lib/state-sync-client',{
    fetchStateSnapshot:async()=>({rev:1,data:normalizeBoardDoc(get())}),
    fetchStateMeta:async()=>null,
    putStateDoc:async(doc,data,baseRev)=>{sent.push({doc,data,baseRev});return {ok:true,snapshot:{rev:baseRev+1,data}}},
  })
  const dispose=load('lib/board-sync').initBoardSync()
  try {
    await new Promise(resolve=>setImmediate(resolve))
    assert.ok(snapshots>0);snapshots=0
    for(let i=0;i<60;i++)get().panView(1,-1)
    assert.equal(snapshots,0);assert.equal(sent.length,0)
    await new Promise(resolve=>setTimeout(resolve,550))
    assert.equal(sent.length,1);assert.equal(sent[0].doc,'board');assert.equal(sent[0].baseRev,1)
    assert.deepEqual(sent[0].data.viewport,get().viewport);assert.deepEqual(saved().viewport,get().viewport)
    get().panView(2,4);get().panView(-2,-4)
    await new Promise(resolve=>setTimeout(resolve,550))
    assert.equal(sent.length,1)
    console.log('OK board sync: no snapshots during 60 pans, one final PUT, no PUT for unchanged document')
  } finally {dispose()}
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
