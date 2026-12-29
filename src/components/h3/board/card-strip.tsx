'use client'
import { createContext,useContext } from 'react'
import { ChevronLeft,ChevronRight,Expand,Star,Ellipsis,Download,Lock } from 'lucide-react'
import {useTranslation} from 'react-i18next'
import {useBoardStore,type BoardMediaItem} from '@/lib/board-store'
import {takesOf,takeIndex,chooseTake} from '@/lib/board-workspace'
import {boardMediaUrl} from './board-media'
import {toneValue} from './board-tone'

export type BoardCommand={id:string;action:'view'|'menu'|'props';x?:number;y?:number}
export function boardCommand(id:string,action:BoardCommand['action'],x?:number,y?:number){
  window.dispatchEvent(new CustomEvent('h3:board-command',{detail:{id,action,x,y}}))
}
export const ActiveFrame=createContext<string|undefined>(undefined)
export function CardStrip({item,scale,locked}:{item:BoardMediaItem;scale:number;locked:boolean}){
  const {t}=useTranslation(), all=takesOf(item),n=takeIndex(item)
  const active=useContext(ActiveFrame)===item.id
  const step=(d:number)=>chooseTake(item.id,(n+all.length+d)%all.length)
  return <div data-nogesture data-current={active} onDoubleClick={e=>e.stopPropagation()} className="bw-card-tools" style={{width:item.width/scale,transform:`scale(${scale})`}}>
    {locked && <span className="bw-pin"><Lock/></span>}
    <div className="bw-hover">
      {item.tag && <i style={{background:toneValue(item.tag)}}/>}
      <button title={t('На весь экран')} onClick={()=>boardCommand(item.id,'view')}><Expand/></button>
      <button title={t('Избранное')} aria-pressed={!!item.favorite} onClick={()=>useBoardStore.getState().patchItem(item.id,{favorite:!item.favorite})}><Star fill={item.favorite?'currentColor':'none'}/></button>
      <a title={t('Скачать')} href={boardMediaUrl(item.media)} download={item.media.filename}><Download/></a>
      <button title={t('Свойства')} onClick={()=>boardCommand(item.id,'props')}><Ellipsis/></button>
    </div>
    {all.length>1 && <div className="bw-takes"><button disabled={!!item.regen} title={t('Предыдущий дубль')} onClick={()=>step(-1)}><ChevronLeft/></button>{n+1} / {all.length}{item.best===n?' ★':''}<button disabled={!!item.regen} title={t('Следующий дубль')} onClick={()=>step(1)}><ChevronRight/></button></div>}
  </div>
}
