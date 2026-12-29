'use client'
import {useState,useEffect,useRef} from 'react'
import {createPortal} from 'react-dom'
import {useTranslation} from 'react-i18next'
import {ChevronLeft,ChevronRight,Pause,Play,X,Columns2} from 'lucide-react'
import {type BoardMediaItem} from '@/lib/board-store'
import {takeIndex,takesOf,titleOf} from '@/lib/board-workspace'
import {boardMediaUrl} from './board-media'

export function StoryView({frames,story=false,close,compare=false}:{frames:BoardMediaItem[];story?:boolean;close:()=>void;compare?:boolean}){
  const {t}=useTranslation(),[index,setIndex]=useState(0),[playing,setPlaying]=useState(false)
  const [split,setSplit]=useState(50),[comparison,setComparison]=useState(compare)
  const frame=frames[index],takes=takesOf(frame),active=takeIndex(frame)
  const [other,setOther]=useState(active>0?active-1:1)
  const video=useRef<HTMLVideoElement>(null),second=useRef<HTMLVideoElement>(null)
  const seek=useRef<HTMLInputElement>(null)
  const [videoPlaying,setVideoPlaying]=useState(false)
  const match=comparison && takes.length>1 && takes[other]
  const compareVideo=!!match && frame.type==='video'
  const elapsed=useRef(0),dialog=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const previous=document.activeElement as HTMLElement|null
    dialog.current?.focus()
    const notify=()=>window.dispatchEvent(new Event('h3:board-screen'))
    notify();return()=>{previous?.focus?.({preventScroll:true});requestAnimationFrame(notify)}
  },[])
  const next=(d:number)=>{
    if(!story||frames.length===1)return
    setIndex(i=>(i+d+frames.length)%frames.length);setComparison(false);setOther(0)
  }
  function toggle(){
    if((compareVideo||!story) && video.current){
      if(video.current.paused)void video.current.play().catch(()=>setVideoPlaying(false))
      else video.current.pause()
      return
    }
    setComparison(false)
    if(!playing && elapsed.current>=1000*(frame.duration||5)){
      elapsed.current=0
      if(video.current)video.current.currentTime=0
      setIndex(0)
    }
    setPlaying(!playing)
  }
  function alignComparison(){
    const main=video.current,other=second.current
    if(!main||!other||!other.readyState)return
    other.currentTime=Math.min(main.currentTime,other.duration)
    other.playbackRate=main.playbackRate
    if(!main.paused && main.currentTime<other.duration)void other.play().catch(()=>{})
    else other.pause()
  }
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();return}
      if(e.key==='Tab'){
        const controls=dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),select,input,video')
        if(!controls?.length)return
        const first=controls[0],last=controls[controls.length-1]
        if(e.shiftKey && (e.target===first||e.target===dialog.current)){e.preventDefault();last.focus()}
        if(!e.shiftKey && e.target===last){e.preventDefault();first.focus()}
        return
      }
      if((e.target as HTMLElement)?.matches?.('input,select,video'))return
      if(story && e.key==='ArrowRight')next(1)
      else if(story && e.key==='ArrowLeft')next(-1)
      else if(e.code==='Space' && (story||frame.type==='video'))toggle()
      else return
      e.preventDefault();e.stopPropagation()
    }
    window.addEventListener('keydown',key,true);return()=>window.removeEventListener('keydown',key,true)
  })
  useEffect(()=>{elapsed.current=0},[index])
  useEffect(()=>{
    if(!playing){video.current?.pause();return}
    const started=performance.now(),duration=1000*(frame.duration||5)
    void video.current?.play().catch(()=>{})
    const timer=setTimeout(()=>{
      elapsed.current=duration
      if(index===frames.length-1)setPlaying(false);else setIndex(i=>i+1)
    },Math.max(0,duration-elapsed.current))
    return()=>{clearTimeout(timer);elapsed.current=Math.min(duration,elapsed.current+performance.now()-started)}
  },[index,playing,frame.duration,frames.length])
  const paused=compareVideo?!videoPlaying:!playing
  return createPortal(<div ref={dialog} tabIndex={-1} role="dialog" aria-label={t('Просмотр')} aria-modal="true" className="bw-modal">
    <div className="bw-screen">
      {frame.type==='image'?<img src={boardMediaUrl(frame.media)} alt={titleOf(frame)}/>:
        <video controls={!compareVideo} key={frame.id} ref={video} src={boardMediaUrl(frame.media)}
          onPlaying={()=>{setVideoPlaying(true);alignComparison()}} onWaiting={()=>second.current?.pause()}
          onPause={e=>{setVideoPlaying(false);second.current?.pause();if(playing&&!e.currentTarget.ended)setPlaying(false)}}
          onTimeUpdate={e=>{if(seek.current && e.currentTarget.duration)seek.current.value=String(e.currentTarget.currentTime/e.currentTarget.duration)}}
          onSeeked={alignComparison} onRateChange={alignComparison}/>}
      {match && <div className="bw-wipe" style={{clipPath:`inset(0 ${100-split}% 0 0)`}}>{frame.type==='image'?<img src={boardMediaUrl(match)} alt=""/>:<video muted ref={second} src={boardMediaUrl(match)} onLoadedMetadata={alignComparison}/>}</div>}
      {match && <i style={{left:split+'%'}}/>}
    </div>
    {compareVideo && <input className="bw-scrub" type="range" ref={seek} min={0} max={1} step="any" aria-label={t('Перемотка')}
      defaultValue={video.current && video.current.duration?video.current.currentTime/video.current.duration:0}
      onChange={e=>{const v=video.current;if(v && Number.isFinite(v.duration))v.currentTime=v.duration*Number(e.target.value)}}/>}
    {story && <div className="bw-caption"><b>{index+1} / {frames.length}　{titleOf(frame)}</b><span>{[frame.camera,frame.action].filter(Boolean).join(' · ')}</span></div>}
    {(story||takes.length>1) && <div className="bw-controls">
      {story && frames.length>1 && <button title={t('Предыдущий кадр')} onClick={()=>next(-1)}><ChevronLeft/></button>}
      {(story||compareVideo) && <button title={paused?t('Воспроизведение'):t('Пауза')} onClick={toggle}>{paused?<Play/>:<Pause/>}</button>}
      {story && frames.length>1 && <button title={t('Следующий кадр')} onClick={()=>next(1)}><ChevronRight/></button>}
      {takes.length>1 && <button aria-pressed={comparison} onClick={()=>{setPlaying(false);setOther(active===0?1:0);setComparison(!comparison)}}><Columns2/>{t('Сравнить')}</button>}
      {match && <><select aria-label={t('Дубль')} value={other} onChange={e=>setOther(+e.target.value)}>{takes.map((_,i)=>i!==active && <option value={i} key={i}>{t('Дубль')} {i+1}</option>)}</select>
        <input type="range" aria-label={t('Сравнить')} value={split} onChange={e=>setSplit(+e.target.value)}/></>}
    </div>}
    <button className="bw-close" title={t('Закрыть')} onClick={close}><X/></button>
  </div>,document.body)
}
