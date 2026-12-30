'use client'
import {useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {useTranslation} from 'react-i18next'
import {ChevronDown,Clapperboard,FolderOpen,Frame,GalleryHorizontalEnd,Map,PanelRight,Plus,Redo2,SlidersHorizontal,Undo2,X} from 'lucide-react'
import {useBoardStore as board,groupMembers,itemBounds,isBoxed,isLocked,visibleOnBoard,type BoardItem,type BoardMediaItem} from '@/lib/board-store'
import {screenToWorld,unionBounds} from '@/lib/board-geometry'
import {historyStep,lockSelection,makeArea,mediaItem,ordered,storyboard,storyLabel,switchProject,trackChanges,useSteps,type Project} from '@/lib/board-workspace'
import {toast} from '@/lib/toast'
import {Properties,StoryPanel} from './board-inspector'
import {StoryView} from './story-view'
import {boardMediaUrl} from './board-media'
import {ActiveFrame,type BoardCommand} from './card-strip'
import './workspace.css'

type Tab='rail'|'props'|'story'|'projects'
const tabs=[['rail','Источники',GalleryHorizontalEnd],['props','Свойства',SlidersHorizontal],['story','Раскадровка',Clapperboard]] as const
function BoardMenu({menu,close,children}:{menu:BoardCommand;close:()=>void;children:ReactNode}){
  const ref=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const el=ref.current,host=el?.parentElement
    if(!el||!host)return
    const place=()=>{
      const r=host.getBoundingClientRect()
      if(!r.width||!r.height)return
      const x=((menu.x??r.left)-r.left)*host.clientWidth/r.width
      const y=((menu.y??r.top)-r.top)*host.clientHeight/r.height
      el.style.left=Math.max(4,Math.min(x,host.clientWidth-el.offsetWidth-4))+'px'
      el.style.top=Math.max(4,Math.min(y,host.clientHeight-el.offsetHeight-4))+'px'
    }
    place()
    const observer=new ResizeObserver(place)
    observer.observe(host);observer.observe(el)
    return ()=>observer.disconnect()
  },[menu])
  return <div className="bw-curtain" onPointerDown={close} onContextMenu={e=>{e.preventDefault();close()}}>
    <div ref={ref} role="menu" className="bw-menu" onPointerDown={e=>e.stopPropagation()} onClick={close}>{children}</div>
  </div>
}
function PanelGrip(){
  const {t}=useTranslation()
  const start=useRef({width:0,x:0,scale:1})
  return <div className="board-rail__resizer" title={t('Ширина панели')} onPointerDown={e=>{
    const host=e.currentTarget.parentElement!
    start.current={width:host.offsetWidth,x:e.clientX,scale:host.getBoundingClientRect().width/host.offsetWidth||1}
    e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId)
  }} onPointerMove={e=>{
    if(!e.currentTarget.hasPointerCapture(e.pointerId))return
    const {x,width,scale}=start.current
    board.getState().setRailWidth(width+(x-e.clientX)/scale)
  }}><span className="board-rail__resizer-line"/></div>
}
function LayoutPreview({items}:{items:BoardItem[]}){
  const vp=board(s=>s.viewport)
  return items.filter(isBoxed).map(i=><div key={i.id} className="bw-ghost" style={{left:i.x*vp.zoom+vp.x,top:i.y*vp.zoom+vp.y,width:i.width*vp.zoom,height:i.height*vp.zoom}}/>)
}
function Minimap({list}:{list:BoardItem[]}){
  const {t}=useTranslation(),viewport=board(s=>s.viewport),box=board(s=>s.container)
  const {rects,content,smallest}=useMemo(()=>{
    const rects=list.map(itemBounds)
    const smallest=rects.reduce((min,r)=>Math.min(min,r.w,r.h),Infinity)
    return {rects,content:unionBounds(rects),smallest}
  },[list])
  const view={x:-viewport.x/viewport.zoom,y:-viewport.y/viewport.zoom,w:box.w/viewport.zoom,h:box.h/viewport.zoom}
  const {x,y,w,h}=unionBounds([content,view])
  const k=Math.min(160/Math.max(w,1),98/Math.max(h,1)),dx=(170-w*k)/2-x*k,dy=(108-h*k)/2-y*k
  // (1457) Двигаем группу целиком. Для тонких стрелок и мелких объектов
  // сохраняем минимум ~2 px, меняя его ступенями по 5% (до 0.1 px).
  const minSide=smallest*k>=2?0:1.05**Math.ceil(Math.log(2/k)/Math.log(1.05))
  const marks=useMemo(()=>rects.map((r,i)=><rect key={list[i].id}
    x={r.x} y={r.y} width={Math.max(minSide,r.w)} height={Math.max(minSide,r.h)}
    fill="currentColor" opacity={list[i].area?.1:.38}/>),[rects,list,minSide])
  return <svg className="bw-map" aria-label={t('Миникарта')} viewBox="0 0 170 108" onPointerDown={e=>{
    const b=e.currentTarget.getBoundingClientRect(),cx=((e.clientX-b.left)*170/b.width-dx)/k,cy=((e.clientY-b.top)*108/b.height-dy)/k
    board.setState({targetViewport:{zoom:viewport.zoom,x:box.w/2-cx*viewport.zoom,y:box.h/2-cy*viewport.zoom}})
  }}>
    <g transform={`translate(${dx} ${dy}) scale(${k})`}>{marks}</g>
    <rect x={dx+view.x*k} y={dy+view.y*k} width={view.w*k} height={view.h*k} fill="var(--mode)" fillOpacity=".1" stroke="var(--mode)"/>
  </svg>
}
function Projects(){
  const {t}=useTranslation(),projects=board(s=>s.projects),name=board(s=>s.projectName)
  function change(p?:Project,copy=false){
    if(Object.values(board.getState().items).some(it=>mediaItem(it)&&it.regen))return toast.error(t('Дождитесь завершения генерации на доске'))
    try{switchProject(p,copy)}catch{toast.error(t('Не удалось сохранить проект. Проверьте свободное место.'))}
  }
  return <><label>{t('Текущая доска')}<input maxLength={100} value={name} placeholder={t('Без названия')} onChange={e=>board.setState({projectName:e.target.value})}/></label>
    <div className="bw-buttons"><button onClick={()=>change()}><Plus/>{t('Новая доска')}</button><button onClick={()=>change(undefined,true)}>{t('Дублировать')}</button></div>
    {projects.map(p=>{
      const cover=Object.values(p.items).find(mediaItem)
      return <div className="bw-project" key={p.projectId}><button onClick={()=>change(p)}>
        {cover?<img src={boardMediaUrl(cover.media,200)} alt=""/>:<FolderOpen/>}
        <span>{p.projectName||t('Без названия')}<small>{new Date(p.modified).toLocaleString()}</small></span></button>
        <button title={t('Удалить')} onClick={()=>{if(confirm(t('Удалить доску?')+' '+p.projectName))board.setState({projects:projects.filter(v=>p!==v)})}}><X/></button></div>
    })}</>
}
export function Workspace({children,rail}:{children:ReactNode;rail:ReactNode}){
  const {t}=useTranslation(),items=board(s=>s.items),selected=board(s=>s.selected),railOpen=board(s=>s.railOpen),projectId=board(s=>s.projectId)
  const name=board(s=>s.projectName)||t('Без названия'),steps=useSteps()
  const width=board(s=>s.railWidth)
  const list=useMemo(()=>Object.values(items),[items])
  const timeline=useMemo(()=>list.filter(mediaItem).filter(it=>it.order).sort(ordered),[list])
  const visible=useMemo(()=>list.filter(it=>visibleOnBoard(it,items)),[items,list])
  const surface=useRef<HTMLDivElement>(null)
  const selection=selected.map(id=>items[id]).filter(Boolean)
  const [tab,setTab]=useState<Tab>('rail'),[map,setMap]=useState(true),[busy,setBusy]=useState(false)
  const [preview,setPreview]=useState<BoardItem[]>([]),[menu,setMenu]=useState<BoardCommand|null>(null)
  const [storyPos,setStoryPos]=useState(0)
  const activeIndex=selected.length===1?timeline.findIndex(i=>i.id===selected[0]):-1
  const frameIndex=activeIndex>=0?activeIndex:Math.min(storyPos,timeline.length-1)
  const [screen,setScreen]=useState<{frames:BoardMediaItem[];story?:boolean;compare?:boolean}|null>(null)
  const show=(tab:Tab)=>{setTab(tab);board.getState().setRailOpen(true);setMenu(null);setPreview([])}
  const view=(it:BoardMediaItem,compare=false)=>setScreen({frames:[it],compare})
  const run=async(fn:()=>Promise<void>)=>{
    if(busy)return
    setBusy(true);try{await fn()}catch(e){toast.error(t('Не удалось выполнить действие'),{description:String(e)})}finally{setBusy(false)}
  }
  useEffect(trackChanges,[])
  useEffect(()=>{setPreview([])},[selected,railOpen])
  useEffect(()=>{setMenu(null);setPreview([]);setScreen(null);setStoryPos(0)},[projectId])
  useEffect(()=>{
    const command=(e:Event)=>{
      const c=(e as CustomEvent<BoardCommand>).detail,s=board.getState(),item=s.items[c.id]
      if(!item)return
      if(c.action==='view' && mediaItem(item)){
        setScreen({frames:[item]});return
      }
      if(c.action==='props')s.setSelection([c.id])
      else if(!s.selected.includes(c.id))s.setSelection(groupMembers(item,s.items))
      if(c.action==='menu')setMenu(c);else show('props')
    }
    const key=(e:KeyboardEvent)=>{
      if(document.querySelector('.bw-modal'))return
      if(e.key==='Escape'){
        if(document.querySelector('.bw-menu'))e.preventDefault()
        setMenu(null);setPreview([])
      }
      if(!(e.ctrlKey||e.metaKey)||(e.target as HTMLElement)?.closest?.('input,textarea,[contenteditable=true]'))return
      if(e.code==='KeyZ'||e.code==='KeyY'){e.preventDefault();historyStep(e.shiftKey||e.code==='KeyY')}
    }
    const sources=()=>show('rail')
    window.addEventListener('h3:board-sources',sources)
    window.addEventListener('h3:board-command',command);window.addEventListener('keydown',key,true)
    return()=>{window.removeEventListener('h3:board-sources',sources);window.removeEventListener('h3:board-command',command);window.removeEventListener('keydown',key,true)}
  },[])
  const s=board.getState(),lock=lockSelection(selection,items),movable=selection.filter(it=>!isLocked(it,items))
  const canLayer=movable.some(it=>!it.area),selectedMedia=selection.filter(mediaItem)
  const storyAction=storyLabel(selectedMedia,!!timeline.length)
  const addArea=()=>{makeArea(selection.filter(isBoxed).filter(it=>!it.area&&!isLocked(it,items)),t('Сцена'));show('props')}
  function pasteAtMenu(){
    const el=surface.current
    if(!el||!menu)return
    const r=el.getBoundingClientRect()
    const point={x:((menu.x??r.left)-r.left)*el.clientWidth/r.width,y:((menu.y??r.top)-r.top)*el.clientHeight/r.height}
    const live=board.getState()
    live.pasteItems(screenToWorld(point,live.viewport))
  }
  const createStory=()=>{storyboard(selectedMedia);show('story')}
  const panel=railOpen&&tab!=='rail'
  return <div className="bw-root">
    <div className="bw-stage">
      <header className="bw-header">
        <button className="bw-name" onClick={()=>show('projects')}><FolderOpen/><b>{name}</b><ChevronDown/></button>
        <button title={t('Отменить')+' · Ctrl+Z'} disabled={!steps.undo} onClick={()=>historyStep()}><Undo2/></button>
        <button title={t('Повторить')+' · Ctrl+Y'} disabled={!steps.redo} onClick={()=>historyStep(true)}><Redo2/></button>
        <span className="bw-spacer"/>
        <button title={t('Область')} onClick={addArea}><Frame/><span>{t('Область')}</span></button>
        <button title={t('Раскадровка')} onClick={()=>show('story')}><Clapperboard/><span>{t('Раскадровка')}</span></button>
        <button title={t('Миникарта')} aria-pressed={map} onClick={()=>setMap(!map)}><Map/></button>
        <button title={t('Боковая панель')} aria-expanded={railOpen} onClick={()=>s.setRailOpen(!railOpen)}><PanelRight/></button>
      </header>
      <div ref={surface} className="bw-surface" onContextMenu={e=>{if((e.target as HTMLElement).closest('input,textarea'))return;e.preventDefault();s.clearSelection();setMenu({id:'',action:'menu',x:e.clientX,y:e.clientY})}}>
        <ActiveFrame.Provider value={railOpen && tab==='story'?timeline[frameIndex]?.id:undefined}>{children}</ActiveFrame.Provider>
        {preview.length>0 && <LayoutPreview items={preview}/>}
        {map && !!visible.length && <Minimap list={visible}/>}
      </div>
    </div>
    {railOpen && <aside className="bw-aside" style={{width:Math.max(340,width)}}>
      {panel && <PanelGrip/>}
      <div className="bw-tabs">{tabs.map(([id,label,Icon])=><button key={id} aria-pressed={tab===id} title={t(label)} onClick={()=>show(id)}><Icon/>{t(label)}</button>)}<button title={t('Закрыть')} onClick={()=>{s.setRailOpen(false);setPreview([])}}><X/></button></div>
      {!panel?rail:<div className="bw-fields" key={projectId+tab}>
        {tab==='projects' && <Projects/>}
        {tab==='props' && <Properties selection={selection} preview={setPreview} openStory={()=>show('story')} view={view} run={run}/>}
        {tab==='story' && <StoryPanel frames={timeline} i={frameIndex} setPos={setStoryPos} title={name} run={run} play={()=>setScreen({frames:timeline,story:true})}/>}
      </div>}
    </aside>}
    {menu && <BoardMenu menu={menu} close={()=>setMenu(null)}>
        {selection.length?<><button onClick={()=>show('props')}>{t('Свойства')}</button>
          {!!selectedMedia.length && <button onClick={createStory}>{t(storyAction)}</button>}
          <button onClick={()=>s.copyItems(selected)}>{t('Копировать')}</button><button onClick={()=>s.duplicate(selected)}>{t('Дублировать')}</button>
          <button disabled={lock.disabled} onClick={lock.toggle}>{lock.owner?t('К области'):lock.locked?t('Разблокировать'):t('Закрепить')}</button>
          <button disabled={!canLayer} onClick={()=>s.raise(selected)}>{t('На передний план')}</button><button disabled={!canLayer} onClick={()=>s.lower(selected)}>{t('На задний план')}</button>
          <button disabled={!movable.length} onClick={()=>s.removeItems(selected)}>{t('Удалить')}</button></>:<>
          <button onClick={()=>show('projects')}>{t('Доски')}</button><button onClick={()=>show('rail')}>{t('Открыть источники')}</button>
          <button disabled={!s.clipboard.length} onClick={pasteAtMenu}>{t('Вставить')}</button><button onClick={addArea}>{t('Область')}</button><button onClick={()=>s.fitToContent()}>{t('Вписать содержимое')}</button></>}
      </BoardMenu>}
    {screen && <StoryView {...screen} close={()=>setScreen(null)}/>}
    {busy && <div className="bw-busy" role="status">{t('Подготовка…')}</div>}
  </div>
}
