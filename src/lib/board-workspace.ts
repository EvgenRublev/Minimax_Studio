import { create } from 'zustand'
import { fitViewport, unionBounds } from './board-geometry'
import { flushBoardStorage, isLocked, itemBounds, reattachArrows, useBoardStore as board, type BoardItem, type BoardMediaItem } from './board-store'
import { DEFAULT_STORY_SETTINGS, layoutStoryboard, normalizeStorySettings, STORY_CAPTION_SPACE, type BoardStorySettings } from './board-story'

type State = ReturnType<typeof board.getState>
type Snapshot = Pick<State, 'items' | 'selected' | 'maxZ'>
export type Project = Pick<State, 'items' | 'maxZ' | 'viewport' | 'projectName' | 'projectId' | 'modified'> & { storySettings?: BoardStorySettings }
export type Box = Exclude<BoardItem, {type:'arrow'}>
export const mediaItem = (it: BoardItem): it is BoardMediaItem => it.type === 'image' || it.type === 'video'
export const titleOf = (it: BoardItem) => it.label || ('text' in it ? it.text : mediaItem(it) ? it.media.filename : '')
export const ordered = (a: BoardMediaItem,b: BoardMediaItem) => (a.order ?? Infinity)-(b.order ?? Infinity) || a.y-b.y || a.x-b.x
export const sequenceOrder = (a:BoardMediaItem,b:BoardMediaItem) => (a.order ?? Infinity)-(b.order ?? Infinity) || a.x-b.x || a.y-b.y
export const takesOf = (it: BoardMediaItem):NonNullable<BoardMediaItem['takes']> => it.takes?.length ? it.takes : [it.media]
export function takeIndex(it: BoardMediaItem) {
  return takesOf(it).findIndex(m => m.filename===it.media.filename && m.subfolder===it.media.subfolder && m.source===it.media.source)
}
/** The visible draft lives on the card; parked takes retain their own edits. */
export function rememberDraft(item: BoardMediaItem) {
  const active=takeIndex(item)
  return takesOf(item).map((take,i)=>i===active?{...take,draft:item.prompt}:take)
}
export function chooseTake(id:string,index:number) {
  const state=board.getState(), item=state.items[id]
  if(!item || !mediaItem(item) || item.regen || index===takeIndex(item))return
  const takes=rememberDraft(item)
  if(!takes[index])return
  const {draft,...media}=takes[index]
  state.patchItem(id,{media,takes,prompt:draft})
}
export function separateTakes(item:BoardMediaItem){
  const s=board.getState(),active=takeIndex(item)
  if(active<0 || item.regen || isLocked(item,s.items))return
  const cards=rememberDraft(item).map(({draft,...media},i)=>{
    const keep=i===active
    return {...item,media,prompt:draft,id:keep?item.id:crypto.randomUUID(),z:keep?item.z:s.maxZ+i+1,
      x:item.x+(i-active)*(item.width+24),group:keep?item.group:undefined,parent:keep?item.parent:undefined,
      label:keep?item.label:media.filename.replace(/\.[^.]+$/,''),takes:undefined,best:undefined,
      order:keep?item.order:undefined,regen:null,favorite:i===item.best || (keep && item.favorite)}
  })
  commitItems(cards);focusItems(cards)
}
export function focusItems(items: BoardItem[]) {
  if (!items.length) return
  const {container,items:all}=board.getState()
  const reveal=new Set<string>()
  for(const it of items){
    for(const id of it.type==='arrow'?[it.id,it.fromId,it.toId]:[it.id]){
      const parent=id && all[id]?.parent
      if(parent && all[parent]?.collapsed)reveal.add(parent)
    }
  }
  if(reveal.size)commitItems([...reveal].map(id=>({...all[id],collapsed:false})))
  const settings=board.getState().storySettings
  const captionSpace=settings.showCaptions||settings.showNumbers?STORY_CAPTION_SPACE:0
  const b=unionBounds(items.map((it)=>{
    const base=itemBounds(it)
    return mediaItem(it)&&it.order?{...base,h:base.h+captionSpace}:base
  }))
  const v=fitViewport({...b,w:Math.max(1,b.w),h:Math.max(1,b.h)},container)
  board.setState({targetViewport:v,selected:items.map(it=>it.id)})
}

export function lockSelection(selection:BoardItem[],items:State['items']){
  const direct=selection.filter(it=>!it.parent || !items[it.parent]?.locked)
  const parent=selection[0]?.parent
  const owner=!direct.length && parent && selection.every(it=>it.parent===parent)?items[parent]:undefined
  const locked=direct.length>0 && direct.every(it=>it.locked)
  return {locked,owner,disabled:!direct.length&&!owner,toggle:()=>{
    if(owner)focusItems([owner])
    else commitItems(direct.map(it=>({...it,locked:!locked})))
  }}
}

export function storyLabel(media:BoardMediaItem[],hasTimeline:boolean){
  return media.every(it=>it.order)?'Раскадровка':hasTimeline?'Добавить в раскадровку':'Создать раскадровку'
}

// Each snapshot shares unchanged objects. A continuous pointer gesture is one edit.
const past:Snapshot[]=[], future:Snapshot[]=[]
export const useSteps=create<{undo:boolean;redo:boolean}>(()=>({undo:false,redo:false}))
let restoring=false, gesture=false, recorded=false, lastField:EventTarget|null=null, lastTime=0
const syncSteps=()=>useSteps.setState({undo:!!past.length,redo:!!future.length})
const snapshot=({items,selected,maxZ}:State):Snapshot=>({items,selected,maxZ})
export function trackChanges(){
  const begin=()=>{gesture=true; recorded=false;lastField=null}
  const end=()=>{gesture=false}
  window.addEventListener('pointerdown',begin,true)
  window.addEventListener('pointerup',end,true)
  window.addEventListener('pointercancel',end,true)
  window.addEventListener('blur',end)
  const off=board.subscribe((s,p)=>{
    if(s.projectId!==p.projectId || s.remoteEpoch!==p.remoteEpoch){
      past.length=future.length=0;lastField=null;recorded=false;syncSteps();return
    }
    if(restoring || s.items===p.items || s.sizingEpoch!==p.sizingEpoch)return
    const field=document.activeElement?.matches('input,textarea,[contenteditable=true]') ? document.activeElement : null
    const merge=(gesture && recorded) || (field && lastField===field && Date.now()-lastTime<750)
    lastField=field;lastTime=Date.now();recorded=true
    if(merge && past.length && !future.length)return
    past.push(snapshot(p));if(past.length>60)past.shift()
    future.length=0;syncSteps()
  })
  return ()=>{
    off();end();lastField=null;past.length=future.length=0;syncSteps()
    window.removeEventListener('pointerdown',begin,true);window.removeEventListener('pointerup',end,true)
    window.removeEventListener('pointercancel',end,true);window.removeEventListener('blur',end)
  }
}
export function historyStep(redo=false){
  const next=(redo?future:past).pop();if(!next)return
  const s=board.getState();(redo?past:future).push(snapshot(s))
  restoring=true;lastField=null
  try {
    const items={...next.items}
    for(const it of Object.values(items))if(mediaItem(it)){
      const live=s.items[it.id]
      if(it.regen || (live && mediaItem(live) && live.regen))items[it.id]={...it,regen:live && mediaItem(live)?live.regen:null}
    }
    board.setState({...next,items,arrowFromId:null,drawTool:null})
  } finally {restoring=false;syncSteps()}
}

export function switchProject(target?:Project,copy=false){
  const {projectId,projectName,items,maxZ,viewport,projects,storySettings}=board.getState()
  const current={projectId,projectName,items,maxZ,viewport,modified:Date.now(),storySettings}
  const next=target
    ? {...target,storySettings:normalizeStorySettings(target.storySettings)}
    : {...current,projectName:copy?projectName+' (2)':'',projectId:crypto.randomUUID(),
      ...(!copy && {items:{},maxZ:1,viewport:{x:0,y:0,zoom:1},storySettings:DEFAULT_STORY_SETTINGS})}
  const saved=[current,...projects.filter(p=>p.projectId!==next.projectId)]
  // Keep the previous document intact if the browser storage is full.
  flushBoardStorage()
  const old=localStorage.getItem('h3-board')
  if(old){
    const data=JSON.parse(old)
    localStorage.setItem('h3-board',JSON.stringify({...data,state:{...data.state,...next,projects:saved,targetViewport:next.viewport}}))
  }
  board.setState({...next,projects:saved,selected:[],targetViewport:next.viewport,arrowFromId:null,drawTool:null,snapGuides:[]})
}

export const arrangements=['row','column','grid','mosaic','width','height','spread','align'] as const
export type Arrangement=typeof arrangements[number]
export function arrange(input:Box[],mode:Arrangement){
  const {items}=board.getState()
  const list=input.filter(it=>!it.area && !isLocked(it,items))
  if(!list.length)return []
  const {x,y}=unionBounds(list.map(itemBounds)),gap=28
  const w=Math.max(...list.map(it=>it.width)),h=Math.max(...list.map(it=>it.height))
  const cols=Math.ceil(Math.sqrt(list.length)),bottom=Array<number>(cols).fill(y)
  let left=x,top=y
  if(mode==='spread')list.sort((a,b)=>a.x-b.x)
  const span=Math.max(...list.map(i=>i.x+i.width))-x
  const spacing=Math.max(8,(span-list.reduce((n,i)=>n+i.width,0))/Math.max(1,list.length-1))
  return list.map((it,i)=>{
    const next={...it}
    if(mode==='grid'){next.x=x+i%cols*(w+gap);next.y=y+Math.floor(i/cols)*(h+gap)}
    if(mode==='width'||mode==='mosaic'){next.width=list[0].width;next.height=it.height*next.width/it.width}
    if(mode==='height'){next.height=list[0].height;next.width=it.width*next.height/it.height}
    if(mode==='mosaic'){
      const c=bottom.indexOf(Math.min(...bottom));next.x=x+c*(next.width+gap);next.y=bottom[c];bottom[c]+=next.height+gap
    }
    if(mode==='column'||mode==='width'){next.x=x;next.y=top;top+=next.height+gap}
    if(mode==='row'||mode==='height'||mode==='spread'){next.x=left;if(mode!=='spread')next.y=y;left+=next.width+(mode==='spread'?spacing:gap)}
    if(mode==='align')next.x=x
    return next
  })
}
export function commitItems(changes:BoardItem[],selected?:string[]){
  if(!changes.length)return
  const s=board.getState(),items={...s.items}
  let maxZ=s.maxZ
  for(const it of changes){items[it.id]=it;maxZ=Math.max(maxZ,it.z)}
  board.setState({items:reattachArrows(items,new Set(changes.map(i=>i.id))),maxZ,selected:selected??s.selected})
}
export function makeArea(list:Box[],label:string){
  const {container,viewport}=board.getState()
  const bounds=list.length?unionBounds(list.map(itemBounds)):{x:(container.w/2-275-viewport.x)/viewport.zoom,y:(container.h/2-145-viewport.y)/viewport.zoom,w:550/viewport.zoom,h:290/viewport.zoom}
  const id=crypto.randomUUID()
  commitItems([{id,type:'shape',area:true,label,x:bounds.x-28,y:bounds.y-56,width:bounds.w+56,height:bounds.h+84,
    z:0,createdAt:Date.now(),shape:'rounded',tone:'accent',strokeWidth:2,filled:true,opacity:12},...list.map(i=>({...i,parent:id}))],[id])
}
export function storyboard(list:BoardMediaItem[]){
  if(!list.length)return
  const {items,projectId,storySettings}=board.getState()
  const timeline=Object.values(items).filter(mediaItem).filter(it=>it.order).sort(ordered)
  const added=list.filter(it=>!it.order).sort(sequenceOrder)
  if(!added.length)return
  const frames=[...timeline,...added].map((it)=>({...it,duration:it.duration||5}))
  const laidOut=layoutStoryboard(frames,storySettings)
  const ids=list.map(it=>it.id)
  commitItems(laidOut,ids)
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
    const state=board.getState()
    if(state.projectId===projectId && ids.every(id=>state.selected.includes(id)))focusItems(laidOut)
  }))
}
