import {type BoardMediaItem,useBoardStore} from '@/lib/board-store'
import {useMontageTarget} from '@/lib/montage-target-store'
import {useGenStore} from '@/lib/gen-store'
import {beginReferenceUpload} from '@/lib/assistant-ref-uploads'
import {REF_LIMITS} from '@/lib/assistant-refs'
import {t} from '@/lib/i18n'
import {boardMediaUrl} from './board-media'
import {titleOf} from '@/lib/board-workspace'

async function bitmap(it:BoardMediaItem){
  const image=new Image()
  image.src=boardMediaUrl(it.media,it.type==='video'?960:undefined)
  await image.decode()
  return image
}
function encode(c:HTMLCanvasElement,type='image/png'){
  return new Promise<Blob>((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(new Error(type)),type,.94))
}
function download(blob:Blob,name:string){
  const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),60000)
}
// Raster pages retain Cyrillic, line breaks and the user's installed fonts offline.
export function pdfPages(pages:Uint8Array[]){
  const parts:BlobPart[]=[],offsets:number[]=[]
  let size=0
  function write(chunk:string|Uint8Array){
    const data=typeof chunk==='string'?new TextEncoder().encode(chunk):chunk
    parts.push(data.slice().buffer);size+=data.length
  }
  function obj(text:string){offsets.push(size);write(`${offsets.length} 0 obj\n${text}`)}
  write('%PDF-1.4\n');obj('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  obj(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_,i)=>`${3+i*3} 0 R`).join(' ')}] >>\nendobj\n`)
  pages.forEach((bytes,i)=>{
    obj(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 900 640] /Resources << /XObject << /Im ${4+i*3} 0 R >> >> /Contents ${5+i*3} 0 R >>\nendobj\n`)
    obj(`<< /Type /XObject /Subtype /Image /Width 1800 /Height 1280 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.length} >>\nstream\n`)
    write(bytes);write('\nendstream\nendobj\n')
    const commands='q 900 0 0 640 0 0 cm /Im Do Q\n'
    obj(`<< /Length ${commands.length} >>\nstream\n${commands}endstream\nendobj\n`)
  })
  const start=size
  write(`xref\n0 ${offsets.length+1}\n0000000000 65535 f \n${offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${offsets.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`)
  return new Blob(parts,{type:'application/pdf'})
}
export async function exportFrames(frames:BoardMediaItem[],title:string,pdf:boolean){
  const pages:Uint8Array[]=[],count=Math.ceil(frames.length/6)
  for(let page=0;page<count;page++){
    const canvas=document.createElement('canvas');canvas.width=1800;canvas.height=1280
    const ctx=canvas.getContext('2d')!
    ctx.fillStyle='#fff';ctx.fillRect(0,0,1800,1280);ctx.fillStyle='#191b22';ctx.font='bold 40px Arial'
    ctx.fillText(title,55,70,1480);ctx.font='25px Arial';ctx.fillText(`${page+1} / ${count}`,1620,70)
    for(let n=0;n<6;n++){
      const index=page*6+n,it=frames[index];if(!it)break
      const x=55+n%3*573,y=118+Math.floor(n/3)*562,img=await bitmap(it)
      const k=Math.min(542/img.width,306/img.height)
      ctx.fillStyle='#17191c';ctx.fillRect(x,y,542,306);ctx.drawImage(img,x+(542-img.width*k)/2,y+(306-img.height*k)/2,img.width*k,img.height*k)
      ctx.font='bold 25px Arial';ctx.fillText(`${String(index+1).padStart(2,'0')}   ${titleOf(it)}   ·   ${it.duration||5}s`,x,y+345,540)
      ctx.font='23px Arial';ctx.fillStyle='#394864';ctx.fillText(it.camera||'',x,y+383,540)
      const words=(it.action||it.prompt||'').split(/\s+/);let line='';let row=0
      for(const word of words){
        if(line && ctx.measureText(line+' '+word).width>535){ctx.fillText(line,x,y+420+row++*29,540);line='';if(row===3)break}
        line+=(line?' ':'')+word
      }
      ctx.fillText(row===3?'…':line,x,y+420+row*29,540)
    }
    if(pdf)pages.push(new Uint8Array(await (await encode(canvas,'image/jpeg')).arrayBuffer()))
    else download(await encode(canvas),`${title}-${page+1}.png`)
  }
  if(pdf)download(pdfPages(pages),title+'.pdf')
}
async function readResult(res:Response){
  const result=await res.json().catch(()=>({}))
  if(!res.ok)throw new Error(result.error||`HTTP ${res.status}`)
  return result
}
export async function sendSequence(frames:BoardMediaItem[]){
  const sequence:NonNullable<import('@/lib/montage-target-store').MontageTarget['sequence']>=[]
  for(const it of frames){
    let file=it.media
    if(it.type==='image'){
      const image=await bitmap(it),canvas=document.createElement('canvas'),k=Math.min(1,2048/Math.max(image.width,image.height))
      canvas.width=Math.round(k*image.width);canvas.height=Math.round(k*image.height)
      canvas.getContext('2d')!.drawImage(image,0,0,canvas.width,canvas.height)
      file=await readResult(await fetch('/api/montage/still?duration='+(it.duration||5),{method:'POST',body:await encode(canvas)}))
    }else if(file.source==='input'){
      const blob=await fetch(boardMediaUrl(file));if(!blob.ok)throw new Error(file.filename)
      const data=new FormData();data.append('file',await blob.blob(),file.filename)
      file=await readResult(await fetch('/api/montage/video',{method:'POST',body:data}))
    }
    sequence.push({filename:file.filename,subfolder:file.subfolder,duration:it.duration,label:it.label})
  }
  if(!sequence.length)return
  useMontageTarget.getState().setTarget({...sequence[0],sequence})
  window.dispatchEvent(new Event('h3:goto-montage'))
}
async function inputName(it:BoardMediaItem){
  const m=it.media,path=(m.subfolder?m.subfolder+'/':'')+m.filename
  if(m.source==='input')return path
  const result=await readResult(await fetch('/api/comfy/photo-to-ref',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path})}))
  if(!result.name)throw new Error(path)
  return String(result.name)
}
export async function reference(it:BoardMediaItem){
  const finish=beginReferenceUpload('generate')
  let added=false
  try {
    const name=await inputName(it)
    const gen=useGenStore.getState()
    if(gen.video.refs.length>=REF_LIMITS.total || gen.video.refs.filter(r=>r.kind==='image').length>=REF_LIMITS.image)throw new Error(t('Достигнут лимит референсов'))
    gen.addVideoRefs([{id:crypto.randomUUID(),kind:'image',name,path:name,previewUrl:'',role:'',imageIntent:'identity',includeAudio:false}])
    gen.patchVideo({mode:'ref'})
    added=true
    window.dispatchEvent(new Event('h3:goto-generate'))
  } finally { finish(added) }
}
export async function animateFrames(list:BoardMediaItem[]){
  const project=useBoardStore.getState().projectId
  for(const it of list){
    const first_frame=await inputName(it),img=await bitmap(it)
    const state=useBoardStore.getState(),current=state.items[it.id]
    if(state.projectId!==project)return
    if(!current||current.type!=='image'||current.regen||!current.order||current.media!==it.media)continue
    const video=useGenStore.getState().video
    const animate={generation_mode:'flf',first_frame,first_frame_width:img.width,first_frame_height:img.height,
      prompt:[it.prompt?.trim()||it.action?.trim(),it.camera?.trim()].filter(Boolean).join('. '),video_length:Math.round((it.duration||5)*24),
      resolution:video.resolution,final_resolution_mp:video.finalResolution}
    window.dispatchEvent(new CustomEvent('h3:board-regen',{detail:{itemId:it.id,animate}}))
  }
}
