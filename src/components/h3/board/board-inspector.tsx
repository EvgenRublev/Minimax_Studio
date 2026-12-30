'use client'
import {useEffect,useRef,useState} from 'react'
import {useTranslation} from 'react-i18next'
import {ArrowDown,ArrowUp,Check,Lock,Unlock,Copy,Trash2,Star,Download,ChevronLeft,ChevronRight} from 'lucide-react'
import {useBoardStore as board,isBoxed,isLocked,visibleOnBoard,type BoardItem,type BoardMediaItem} from '@/lib/board-store'
import {arrangements,arrange,chooseTake,commitItems,focusItems,lockSelection,makeArea,mediaItem,separateTakes,storyboard,storyLabel,takesOf,takeIndex,titleOf,sequenceOrder} from '@/lib/board-workspace'
import {layoutStoryboard,STORY_CAPTION_SPACE} from '@/lib/board-story'
import {boardMediaUrl} from './board-media'
import {BOARD_TONE_KEYS,BOARD_TONE_LABELS,toneValue} from './board-tone'
import {animateFrames,exportFrames,reference,sendSequence} from './story-files'
import {toast} from '@/lib/toast'

const labels={row:'В ряд',column:'В столбец',grid:'Сетка',mosaic:'Мозаика',width:'Одинаковая ширина',height:'Одинаковая высота',spread:'Распределить',align:'По левому краю'}
type Run=(fn:()=>Promise<void>)=>void
function sendFrames(list:BoardMediaItem[],run:Run,error:string){
  if(list.length>60){toast.error(error);return}
  run(()=>sendSequence(list))
}
export function Properties({selection,preview,openStory,view,run}:{selection:BoardItem[];preview:(it:BoardItem[])=>void;openStory:()=>void;view:(it:BoardMediaItem,compare?:boolean)=>void;run:Run}){
  const {t}=useTranslation(),first=selection[0],s=board.getState()
  const movable=selection.filter(it=>!isLocked(it,s.items))
  const boxes=movable.filter(isBoxed).filter(it=>!it.area),media=selection.filter(mediaItem)
  const [metadata,setMetadata]=useState<{key:string;data:Record<string,unknown>} | null>(null)
  const file=selection.length===1 && mediaItem(first)?first.media:undefined
  const path=file?.source==='output' ? (file.subfolder?file.subfolder+'/':'')+file.filename : ''
  const metaKey=path ? `${path}:${file?.mtime??''}` : ''
  const meta=metadata?.key===metaKey?metadata.data:{}
  useEffect(()=>{
    if(!path)return
    const controller=new AbortController()
    fetch('/api/comfy/meta?path='+encodeURIComponent(path),{signal:controller.signal,cache:'no-store'})
      .then(r=>r.ok?r.json():{}).then(data=>{if(!controller.signal.aborted)setMetadata({key:metaKey,data:data||{}})}).catch(()=>{})
    return()=>controller.abort()
  },[path,metaKey])
  if(!first)return <p>{t('Выберите объект на доске')}</p>
  const patch=(p:Partial<BoardItem>)=>s.patchItem(first.id,p)
  const group=selection.every(i=>i.group && i.group===first.group)
  const lock=lockSelection(selection,s.items)
  const area=first.area && isBoxed(first)?first:null
  return <>
    <div className="bw-buttons">
      <button className="bw-lock" title={lock.owner||lock.disabled?t('Закреплено вместе с областью'):t('Блокировка перемещения, размера и удаления')} aria-pressed={lock.locked} disabled={lock.disabled} onClick={lock.toggle}>{lock.locked?<Unlock/>:<Lock/>}<span>{lock.owner?t('К области'):lock.locked?t('Разблокировать'):t('Закрепить')}</span></button>
      <button className="bw-icon" title={t('Дублировать')} onClick={()=>s.duplicate(s.selected)}><Copy/></button>
      <button className="bw-icon" title={t('Удалить')} onClick={()=>s.removeItems(s.selected)} disabled={!movable.length}><Trash2/></button>
    </div>
    {selection.length===1 && <>
      <label>{t('Название')}<input maxLength={300} value={first.label||''} placeholder={titleOf(first)} onChange={e=>patch({label:e.target.value})}/></label>
      {first.type==='arrow' && <button aria-pressed={!!first.curved} onClick={()=>patch({curved:!first.curved})}>{t('Изогнутая стрелка')}</button>}
      {area && <><button onClick={()=>patch({collapsed:!area.collapsed})}>{area.collapsed?t('Развернуть'):t('Свернуть')}</button>
        <button disabled={area.collapsed||area.locked} onClick={()=>commitItems(Object.values(s.items).filter(isBoxed).filter(i=>!i.area && !isLocked(i,s.items) && visibleOnBoard(i,s.items) && i.parent!==area.id && i.x>=area.x && i.y>=area.y && i.x+i.width<=area.x+area.width && i.y+i.height<=area.y+area.height).map(i=>({...i,parent:area.id})))}>{t('Включить объекты внутри')}</button></>}
      <div className="bw-colors">{BOARD_TONE_KEYS.map(k=>{
        const chosen=(mediaItem(first)?first.tag:first.tone)===k
        return <button title={t(BOARD_TONE_LABELS[k])} aria-pressed={chosen} key={k} style={{background:toneValue(k)}} onClick={()=>patch(mediaItem(first)?{tag:chosen?undefined:k}:{tone:k})}>{chosen && <Check/>}</button>
      })}</div>
      {mediaItem(first) && <MediaProps key={first.id+metaKey} item={first} meta={meta} run={run} view={view}/>}
    </>}
    {selection.length>1 && <>
      <button onClick={()=>{const id=group?undefined:crypto.randomUUID();commitItems(selection.map(it=>({...it,group:id})))}}>{group?t('Разгруппировать'):t('Группировать')}</button>
      {boxes.length>1 && <><h4>{t('Раскладка')}</h4><div className="bw-arrange" onMouseLeave={()=>preview([])}>
        {arrangements.map(k=><button key={k} onMouseEnter={()=>preview(arrange(boxes,k))} onFocus={()=>preview(arrange(boxes,k))} onBlur={()=>preview([])} onClick={()=>{preview([]);commitItems(arrange(boxes,k))}}>{t(labels[k])}</button>)}
      </div></>}
    </>}
    {!area && boxes.length>0 && <><button onClick={()=>makeArea(boxes.filter(i=>!i.area),t('Сцена'))}>{t('В область')}</button>
      {boxes.some(it=>it.parent)&&<button onClick={()=>commitItems(boxes.map(it=>({...it,parent:undefined})))}>{t('Извлечь из области')}</button>}</>}
    {!!media.length && <>
      <button onClick={()=>{storyboard(media);openStory()}}>{t(storyLabel(media,Object.values(s.items).some(it=>mediaItem(it)&&it.order)))}</button>
      <button className="bw-primary" onClick={()=>sendFrames(media.slice().sort(sequenceOrder),run,t('Максимум 60 шотов на таймлайне'))}>{t('В монтаж')} · {media.length}</button>
    </>}
  </>
}
function MediaProps({item,meta,run,view}:{item:BoardMediaItem;meta:Record<string,unknown>;run:Run;view:(it:BoardMediaItem,compare?:boolean)=>void}){
  const {t}=useTranslation(),takes=takesOf(item),index=takeIndex(item)
  const nested=meta.params && typeof meta.params==='object'?meta.params as Record<string,unknown>:undefined
  const original=nested?.prompt??meta.prompt
  const prompt=item.prompt??(typeof original==='string'?original:'')
  const patch=(p:Partial<BoardMediaItem>)=>board.getState().patchItem(item.id,p)
  const parentLocked=board(s=>!!item.parent && !!s.items[item.parent]?.locked)
  return <>
    <div className="bw-buttons"><button onClick={()=>view(item)}>{t('На весь экран')}</button>
      <button className="bw-icon" title={t('Избранное')} aria-pressed={!!item.favorite} onClick={()=>patch({favorite:!item.favorite})}><Star fill={item.favorite?'currentColor':'none'}/></button>
      <a className="bw-icon" title={t('Скачать')} download={item.media.filename} href={boardMediaUrl(item.media)}><Download/></a></div>
    {takes.length>1 && <><h4>{t('Дубли')} · {takes.length}</h4><div className="bw-strip">{takes.map((m,i)=><button disabled={!!item.regen} key={i} aria-pressed={index===i} onClick={()=>chooseTake(item.id,i)}><img src={boardMediaUrl(m,180)} alt=""/>{i+1}{item.best===i?' ★':''}</button>)}</div>
      <button aria-pressed={index===item.best} onClick={()=>patch({best:index===item.best?undefined:index})}>{index===item.best?t('Лучший дубль'):t('Выбрать лучшим')}</button><button onClick={()=>view(item,true)}>{t('Сравнить')}</button><button disabled={!!item.regen||item.locked||parentLocked} onClick={()=>separateTakes(item)}>{t('Разложить дубли')}</button></>}
    {item.type==='image' && <div className="bw-buttons"><button onClick={()=>{sessionStorage.setItem('h3-board-layer',boardMediaUrl(item.media));window.dispatchEvent(new Event('h3:goto-editor'))}}>{t('В фоторедактор')}</button><button onClick={()=>run(()=>reference(item))}>{t('В референсы')}</button></div>}
    <label>{t('Промпт')}<textarea rows={4} maxLength={32000} value={prompt} onChange={e=>patch({prompt:e.target.value})}/></label>
    {Object.keys(meta).length>0 && <details><summary>{t('Параметры генерации')}</summary><pre>{JSON.stringify(meta,null,2)}</pre></details>}
    {typeof original==='string' && <button disabled={!!item.regen||!prompt.trim()} onClick={()=>window.dispatchEvent(new CustomEvent('h3:board-regen',{detail:{itemId:item.id}}))}>{t('Перегенерировать')}</button>}
  </>
}

function FrameDuration({frame}:{frame:BoardMediaItem}){
  const {t}=useTranslation()
  const [draft,setDraft]=useState<string|null>(null)
  return <label>{t('Длительность, с')}<input type="number" min={.1} max={120} step={.1}
    value={draft??(frame.duration||5)} onChange={e=>setDraft(e.target.value)}
    onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();if(e.key==='Escape')setDraft(null)}}
    onBlur={()=>{
      if(draft===null)return
      const duration=Math.min(120,Math.max(.1,Number(draft)||frame.duration||5))
      if(duration!==frame.duration)board.getState().patchItem(frame.id,{duration})
      setDraft(null)
    }}/></label>
}

function StorySettings({frames}:{frames:BoardMediaItem[]}){
  const {t}=useTranslation()
  const settings=board(s=>s.storySettings)
  const setSettings=board.getState().setStorySettings
  return <details className="bw-story-settings">
    <summary>{t('Настройки раскадровки')}</summary>
    <div className="bw-story-settings__grid">
      <label>{t('Столбцов')}<input type="number" min={1} max={12} step={1} value={settings.columns} onChange={e=>setSettings({columns:Number(e.target.value)})}/></label>
      <label>{t('Ширина кадра')}<input type="number" min={120} max={1000} step={10} value={settings.cardWidth} onChange={e=>setSettings({cardWidth:Number(e.target.value)})}/></label>
      <label>{t('Высота кадра')}<input type="number" min={80} max={800} step={10} value={settings.cardHeight} onChange={e=>setSettings({cardHeight:Number(e.target.value)})}/></label>
      <label>{t('Отступ по X')}<input type="number" min={0} max={200} step={4} value={settings.gapX} onChange={e=>setSettings({gapX:Number(e.target.value)})}/></label>
      <label>{t('Отступ по Y')}<input type="number" min={0} max={200} step={4} value={settings.gapY} onChange={e=>setSettings({gapY:Number(e.target.value)})}/></label>
    </div>
    <div className="bw-story-settings__checks">
      <label><input type="checkbox" checked={settings.showCaptions} onChange={e=>setSettings({showCaptions:e.target.checked})}/>{t('Подписи')}</label>
      <label><input type="checkbox" checked={settings.showNumbers} onChange={e=>setSettings({showNumbers:e.target.checked})}/>{t('Нумерация')}</label>
    </div>
    <button className="bw-primary" disabled={!frames.length} onClick={()=>commitItems(layoutStoryboard(frames,settings))}>{t('Перестроить раскадровку')}</button>
  </details>
}

export function StoryPanel({frames,i,setPos,title,run,play}:{frames:BoardMediaItem[];i:number;setPos:(pos:number)=>void;title:string;run:Run;play:()=>void}){
  const {t}=useTranslation(),frame=frames[i]
  const strip=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if(i<0)return
    setPos(i)
    const el=strip.current?.children[i] as HTMLElement|undefined
    if(el)el.scrollIntoView({block:'nearest',inline:'nearest'})
  },[i,frame?.id,setPos])
  if(!frame)return <><p>{t('Выделите фото или видео и нажмите «Создать раскадровку» в свойствах.')}</p><StorySettings frames={frames}/></>
  const patch=(data:Partial<BoardMediaItem>)=>board.getState().patchItem(frame.id,data)
  const shift=(d:number)=>{
    const copy=frames.slice();copy.splice(i,1);copy.splice(i+d,0,frame)
    commitItems(layoutStoryboard(copy,board.getState().storySettings));setPos(i+d)
  }
  const remove=()=>{
    const current=board.getState().storySettings
    const remaining=frames.filter((_,n)=>n!==i)
    const next=layoutStoryboard(remaining,current)
    const last=next[next.length-1]
    const captionSpace=current.showCaptions||current.showNumbers?STORY_CAPTION_SPACE:0
    const parked=last?{...frame,order:undefined,x:last.x,y:last.y+last.height+captionSpace+current.gapY}:{...frame,order:undefined}
    commitItems([parked,...next])
  }
  const images=frames.filter(it=>it.type==='image'&&!it.regen)
  function animate(){
    if(images.some(it=>!(it.prompt?.trim()||it.action?.trim())))return toast.error(t('Добавьте промпт или описание для каждого кадра'))
    if(window.confirm(t('Поставить в очередь генерацию видео по кадрам?')+' '+images.length))run(()=>animateFrames(images))
  }
  return <>
    <div className="bw-strip" ref={strip}>{frames.map((f,n)=><button key={f.id} aria-pressed={n===i} onClick={()=>{setPos(n);focusItems([f])}}><img src={boardMediaUrl(f.media,200)} alt={titleOf(f)}/>{n+1}</button>)}</div>
    <div className="bw-buttons"><button className="bw-icon" title={t('Раньше')} disabled={!i} onClick={()=>shift(-1)}><ChevronLeft/></button>
      <button onClick={play}>{t('Просмотр')} · {frames.reduce((sum,f)=>sum+(f.duration||5),0).toFixed(1)} {t('с')}</button>
      <button className="bw-icon" title={t('Позже')} disabled={i===frames.length-1} onClick={()=>shift(1)}><ChevronRight/></button></div>
    <StorySettings frames={frames}/>
    <label>{t('Кадр')} {i+1}<input maxLength={300} value={frame.label||''} placeholder={frame.media.filename} onChange={e=>patch({label:e.target.value})}/></label>
    <FrameDuration key={frame.id} frame={frame}/>
    <label>{t('Камера')}<input maxLength={1000} value={frame.camera||''} onChange={e=>patch({camera:e.target.value})}/></label>
    <label>{t('Действие')}<textarea maxLength={4000} value={frame.action||''} onChange={e=>patch({action:e.target.value})}/></label>
    <label>{t('Промпт')}<textarea maxLength={32000} value={frame.prompt||''} onChange={e=>patch({prompt:e.target.value})}/></label>
    <div className="bw-buttons"><button onClick={()=>run(()=>exportFrames(frames,title,false))}><ArrowDown/> PNG</button><button onClick={()=>run(()=>exportFrames(frames,title,true))}><ArrowDown/> PDF</button></div>
    {!!images.length && <button onClick={animate}>{t('Создать видео по кадрам')} · {images.length}</button>}
    <button className="bw-primary" onClick={()=>sendFrames(frames,run,t('Максимум 60 шотов на таймлайне'))}><ArrowUp/>{t('В монтаж')} · {frames.length}</button>
    <button onClick={remove}>{t('Убрать из раскадровки')}</button>
  </>
}
