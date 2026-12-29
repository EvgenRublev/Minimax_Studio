/** (правка 1453) Настоящий MCP и маршруты монтажа + FFmpeg. Временный проект, CPU. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import sharp from 'sharp'
import { rpc, main } from './mcp-agent.mjs'

export async function testMcpMontage({ ROOT, cache, loadTs, check }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-montage-'))
  const cwd = process.cwd(), origFetch = globalThis.fetch
  const prevEnv = { ...process.env }
  const output = path.join(tmp, 'output'), audio = path.join(tmp, 'audio')
  const ffmpeg = path.join(ROOT, 'runtime', 'ffmpeg', 'ffmpeg.exe')
  const ff = (...args) => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], {cwd:tmp, timeout:20000, windowsHide:true})
  const ts = name => path.join(ROOT, 'src', name + '.ts')
  const load = name => loadTs(ts(name)).exports
  const stub = (name, exports) => cache.set(ts(name), { exports })
  try {
    process.chdir(tmp)
    fs.mkdirSync(output)
    process.env.MONTAGE_AUDIO_DIR = audio
    process.env.FFMPEG_PATH = ffmpeg
    const base = 'http://127.0.0.1:3000'
    cache.clear()
    stub('lib/app-config', {getAppConfig: () => ({outputDir:output, comfyCore:tmp, comfyRoot:tmp})})
    stub('lib/mcp/config', {getStudioBaseUrl:()=>base, getStudioVersion:()=> '1.0.0', readMcpSettings:()=>({enabled:true})})
    stub('lib/i18n/server', { st: (s, p) => s.replace(/\{\{(p\d+)\}\}/g, (_, k) => p?.[k] ?? '') })
    const routes = new Map(['mcp','montage/video','montage/audio','montage/render','comfy/file','state'].map(p => ['/api/'+p, load('app/api/'+p+'/route')]))
    globalThis.fetch = async (url, init) => {
      const endpoint = url === (process.env.MINIMAX_MCP_URL || base + '/api/mcp').trim() ? base+'/api/mcp' : url
      const req = new Request(endpoint, init)
      req.headers.set('host', '127.0.0.1:3000')
      const fn = routes.get(new URL(req.url).pathname)?.[req.method]
      if (!fn) throw new Error('Unexpected call: '+url)
      return fn(req)
    }
    ff('-f','lavfi','-i','color=c=red:s=160x90:r=24:d=2','-f','lavfi','-i','sine=frequency=720:sample_rate=48000:duration=2',
      '-c:v','libx264','-threads','1','-c:a','aac',path.join(output,'red.mp4'))
    ff('-f','lavfi','-i','color=c=blue:s=160x90:r=24:d=1','-c:v','libx264','-threads','1','blue.mp4')
    ff('-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1','signal.wav')
    const raw = (name,args={}) => rpc('tools/call', { name:'studio_'+name, arguments:args })
    const call = async (name,args={}) => {
      const result = await raw(name,args)
      if (result.isError) throw new Error(`${name}: ${result.content[0].text.slice(0,1200)}`)
      return result.structuredContent
    }
    const get = () => call('get_montage')
    const split = (key,at) => call('split_montage_clip',{key,at})
    const duplicate = (key,args={}) => call('duplicate_montage_clip',{key,...args})
    const move = (key,args) => call('move_montage_clip',{key,...args})
    const remove = key => call('remove_montage_clip',{key})
    const render = async () => {
      const target = path.join(output,(await call('render_montage',{out_folder:'Финал'})).item_id)
      const pcm = ff('-i',target,'-ac','1','-ar','8000','-f','s16le','-')
      const rgb = ff('-i',target,'-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','-')
      const peak = t => {
        let level=0
        for(let i=Math.round(t*8000);i<(t+0.05)*8000 && i*2<pcm.length;i++) level=Math.max(level,Math.abs(pcm.readInt16LE(i*2)))
        return level
      }
      return { frames:rgb.length/3, color:i=>[...rgb.subarray(3*i,3*i+3)], peak }
    }
    const preview = async times => {
      const res = await raw('preview_montage',{times})
      if(res.isError) throw new Error(res.content[0].text.slice(0,1200))
      const colors=[]
      for(const img of res.content.slice(1)) {
        if(img.mimeType!=='image/jpeg') throw new Error('expected JPEG')
        colors.push([...await sharp(Buffer.from(img.data,'base64')).resize(1,1).raw().toBuffer()])
      }
      return { ...res.structuredContent, colors }
    }
    check((await raw('preview_montage')).isError, 'Монтаж: нет кадров у пустого таймлайна')
    await call('set_montage_sequence',{width:160,height:90,fps:24,codec:'cpu',fit:'contain',quality:'fast'})
    const red=await call('add_montage_shot',{item_id:'red.mp4',trim_start:0.25,trim_end:1.75,gap:0.25,vol:0.35,fade_in:0.2,fade_out:0.1,
      detach_audio:true,fx:{flip_h:true,contrast:0.12}})
    let d=await get(), a=d.audios[0]
    check(a.at===0.25 && a.timeline_len===1.5 && a.vol===35 && a.fade_in===0.2 && a.fade_out===0.1 && d.shots[0].fade_out===0.1,
      'Монтаж: отделённый звук наследует паузу, границы, громкость, фейды')
    const first=await render()
    check(first.frames===42 && first.peak(0.1)===0 && first.peak(0.5)>500,'Монтаж: нет звука в паузе и хвоста в экспорте')
    const insert=await call('add_montage_shot',{item_id:'red.mp4',position:0,detach_audio:true})
    d=await get()
    check(d.audios.every(x=>x.track===1) && d.audios[0].at===2.25 && d.audios[1].at===0,
      'Монтаж: для вставки со звуком учитываются обновлённые позиции пар')
    const independent=await duplicate(insert.audio_key,{at:0.3,track:2})
    await remove(insert.key)
    const separate=(await get()).audios.find(x=>x.key===independent.key)
    check(separate.at===0.3 && !separate.from_shot_key && !separate.from_layer_key,
      'Монтаж: отдельная копия звука сохраняется после удаления видео')
    await remove(independent.key)
    const blue=await call('add_montage_shot',{file:path.join(tmp,'blue.mp4'),position:0})
    check((await get()).audios[0].at===1.25, 'Монтаж: вставка шота сдвигает связанную дорожку')
    await move(red.key,{position:0})
    const update=patch=>call('update_montage_shot',{key:red.key,...patch})
    await update({gap:0,fx:{bright:0.1}})
    d=await get()
    check(d.shots[0].key===red.key && d.audios[0].at===0 && d.shots[0].fx.flipH && d.shots[0].fx.contrast===0.12 && d.shots[0].fx.bright===0.1,
      'Монтаж: перестановка с парой и частичная правка эффектов')
    check((await raw('update_montage_shot',{key:red.key,speed:2})).isError && (await get()).revision===d.revision,
      'Монтаж: скорость связанного клипа защищена от рассинхронизации')
    check((await raw('move_montage_clip',{key:red.audio_key,at:0.5})).isError &&
      (await raw('update_montage_audio',{key:red.audio_key,trim_start:0.5})).isError && (await get()).revision===d.revision,
      'Монтаж: связанный звук нельзя сдвинуть или подрезать независимо от видео')
    await update({trim_start:0.5,trim_end:1.5,vol:0.6,muted:true,fade_in:0.3,fade_out:0.25})
    a=(await get()).audios[0]
    check(a.timeline_len===1 && a.eff_start===0.5 && a.vol===60 && a.muted && a.fade_in===0.3 && a.fade_out===0.25,
      'Монтаж: правки громкости, mute, фейдов и подрезки шота передаются звуку')
    await update({trim_start:0.25,trim_end:1.75,vol:0.35,muted:false,fade_in:0.2,fade_out:0.1})
    await update({fx:null})
    await update({fx:{curves:[[1,0.35]]}})
    await update({fx:{curves:{b:[[0.5,0.6]]},bypassed:{grain:true}}})
    d=await get()
    check(d.shots[0].fx.curves.master[0][1]===0.35 && d.shots[0].fx.curves.b[0][1]===0.6 && d.shots[0].fx.bypassed.grain,
      'Монтаж: общая кривая, синий канал и отдельные выключатели')
    const fileList = () => fs.readdirSync(output,{recursive:true}).sort().join('|')
    const before = fileList()
    const frames=await preview([1.5,0.5,1.45834])
    check(frames.colors.length===3 && frames.colors[0][2]>210 && frames.colors[1][0]<150 && frames.colors[2][0]>50
      && fileList()===before && d.revision===(await get()).revision && !JSON.stringify(frames).includes('jpeg'),
      'Монтаж: JPEG по обе стороны прямой склейки, кривые и порядок кадров, без записи')
    const corrected=await render()
    check(corrected.frames===60 && corrected.color(35)[0]<150 && corrected.color(35)[0]>50 && corrected.color(36)[2]>220,
      'Монтаж: цветовая кривая и точная склейка подтверждены в MP4')
    await update({fx:{bypassed:{curves:true}}})
    check((await preview([0.5])).colors[0][0]>210,'Монтаж: отключение кривых отражено на кадре')
    const pair=await split(red.audio_key,0.75)
    d=await get()
    check(pair.left_key===red.key && d.shots[1].key===pair.right_key && d.audios.length===2 && d.audios[1].from_shot_key===pair.right_key
      && d.audios[1].at===0.75 && d.audios[1].timeline_len===0.75 && d.audios[0].fade_out===0 && d.audios[1].fade_in===0,
      'Монтаж: разрез пары по ключу звука, новые связи и отсутствие внутренних фейдов')
    check((await raw('split_montage_clip',{key:red.key,at:0})).isError && (await get()).revision===d.revision,
      'Монтаж: неверный разрез не меняет документ')
    const joined=await render()
    check(joined.frames===60 && [0.7,0.75].every(t=>joined.peak(t)>0.85*joined.peak(0.4)),
      'Монтаж: звук сохраняется с обеих сторон склейки после разреза')
    const copy=await duplicate(red.key)
    d=await get()
    check(copy.key!==red.key && copy.audio_key!==red.audio_key && d.shots[1].key===copy.key && d.audios.find(x=>x.key===copy.audio_key).at===0.75
      && d.audios.find(x=>x.key===pair.right_audio_key).at===1.5,'Монтаж: дубликат шота со своим аудиоклипом')
    await remove(copy.key)
    await remove(pair.right_key)
    await remove(red.audio_key)
    await update({speed:2,trim_start:0,trim_end:2,muted:true})
    check((await raw('add_montage_audio',{from_shot_key:red.key})).isError, 'Монтаж: нельзя отделить звук при 2×')
    await split(red.key,0.5)
    d=await get()
    check(d.shots[1].eff_start===1 && d.shots[1].at===0.5 && d.shots[2].key===blue.key && d.shots[2].at===1,
      'Монтаж: разрез учитывает скорость 2×')
    const layer=await call('add_montage_layer',{item_id:'red.mp4',at:1.25,trim_start:0.25,trim_end:1.25,vol:0.5,fx:{sat:0}})
    const la=await call('add_montage_audio',{from_layer_key:layer.key})
    const lc=await duplicate(layer.key,{track:2,at:0.25})
    await move(lc.key,{at:0.5,track:3})
    await call('update_montage_layer',{key:lc.key,fx:{flip_h:true},hidden:true})
    d=await get()
    const lca=d.audios.find(x=>x.key===lc.audio_key)
    check(lca.at===0.5 && lca.vol===50 && lca.timeline_len===0.5 && d.layers[1].fx.sat===0 && d.layers[1].track===3,
      'Монтаж: копия и сдвиг слоя со связанным звуком')
    const lp=await split(layer.key,1.5)
    check(lp.left_audio_key===la.key && lp.right_audio_key && (await get()).layers[2].timeline_len===0.25,
      'Монтаж: разрез слоя с отделённым звуком')
    const view=await preview([0.65,1.1,1.4,1.6])
    check(view.colors[0][0]>215 && view.colors[1][2]>215 && Math.abs(view.colors[2][0]-view.colors[2][2])<10 && view.colors[3][0]>45,
      'Монтаж: видимый и скрытый слой, чёрно-белый эффект, подрезка и скорость')
    await call('update_montage_audio',{key:lc.audio_key,unlink:true,at:0.2,muted:true})
    check(!(await get()).layers[1].audio_clip_key,'Монтаж: отвязка аудио для независимого перемещения')
    for(const key of [layer.key,lp.right_key,lc.key,lc.audio_key])await remove(key)
    const signal=await call('add_montage_audio',{file:path.join(tmp,'signal.wav'),muted:true,track:2})
    check((await get()).audios[0].muted,'Монтаж: muted=true при импорте аудио')
    const ac=await duplicate(signal.key)
    await move(ac.key,{at:0.5,track:3})
    const ap=await split(ac.key,1)
    d=await get()
    check(d.audios[2].track===3 && d.audios[2].timeline_len===0.5 && d.audios[2].at===1 && d.audios[2].key===ap.right_key,
      'Монтаж: копия, перемещение и разрез независимого аудио')
    const setVol=vol=>call('update_montage_audio',{key:signal.key,muted:false,vol})
    await setVol(100)
    const normal=await render()
    await setVol(200)
    const loud=await render()
    check(loud.peak(0.5)>normal.peak(0.5)*1.8,'Монтаж: 200% усиливает сигнал в экспортированном MP4')
    let saved
    await main(['call','studio_preview_montage','{}','--save-preview',path.join(tmp,'frames')],value=>{saved=value})
    check(saved.preview_paths.length===4 && saved.preview_paths.every(f=>fs.statSync(f).size>100),'Монтаж: CLI сохраняет четыре JPEG')
    const snap=(await (await fetch(base+'/api/state?doc=montage')).json()).snapshot
    check(snap.data.audioTracks===3 && snap.rev===(await get()).revision,'Монтаж: интерфейс получает актуальные дорожки и ревизию')
    for (const clip of [...snap.data.shots, ...snap.data.audios]) await remove(clip.key)
    ff('-f','lavfi','-i','color=c=red:s=160x90:r=24','-frames:v','25','-c:v','libx264','-threads','1',path.join(output,'short.mp4'))
    const short=await call('add_montage_shot',{item_id:'short.mp4'})
    const hidden=await call('add_montage_layer',{item_id:'red.mp4',hidden:true,at:4})
    const auto=await preview()
    d=await get()
    check(d.duration_sec===6 && d.export_duration_sec===1.042 && auto.frames.at(-1).at===1 && auto.colors.at(-1)[0]>220,
      'Монтаж: последний кадр из 25 при 24 fps, без лишней паузы из-за округления или скрытого слоя')
    check((await raw('preview_montage',{times:[1.1]})).isError && (await raw('preview_montage',{times:Array(9).fill(0)})).isError,
      'Монтаж: таймкоды за пределами экспорта и больше восьми кадров отклоняются')
    await remove(hidden.key)
    await remove(short.key)
    // У соседних кадров разная яркость: на сплошной заливке не заметить сдвиг на кадр.
    ff('-f','lavfi','-i',"nullsrc=s=160x90:r=30:d=5,geq=lum='32+mod(N*47,180)':cb=128:cr=128",
      '-c:v','libx264','-threads','1',path.join(output,'counter.mp4'))
    const counter=await call('add_montage_shot',{item_id:'counter.mp4',trim_start:0.25,trim_end:4.25})
    for (const speed of [1,2,0.5]) {
      await call('update_montage_shot',{key:counter.key,speed})
      const exported=await render()
      const indices=[0,1,15,21,33,38,exported.frames-2,exported.frames-1]
      const seq=await preview(indices.map(i=>i/24))
      const delta=indices.map((n,i)=>Math.abs(exported.color(n)[0]-seq.colors[i][0]))
      check(delta.every(x=>x<10),`Монтаж: совпадение кадров 30 → 24 fps, ${speed}×, отклонения ${delta}`)
    }
    const upper=await call('add_montage_layer',{item_id:'counter.mp4',track:2,at:0.32,trim_start:0.25,trim_end:0.75})
    await call('add_montage_layer',{item_id:'red.mp4',track:1,at:0,muted:true})
    const layered=await render()
    const idx=[7,8,11,13,24,43,62,96]
    const top=await preview(idx.map(i=>i/24))
    const diffs=idx.map((n,i)=>Math.abs(layered.color(n)[0]-top.colors[i][0]))
    check(diffs.every(x=>x<10),`Монтаж: порядок слоёв, дробное начало 0.32 с, отклонения ${diffs}`)
    await call('update_montage_layer',{key:upper.key,fx:{dispersion:3,grain:10,temp:4},fit:'blur'})
    await call('set_montage_sequence',{width:100,height:120})
    const portrait=await preview([1])
    check(portrait.frames[0].width===100 && portrait.frames[0].height===120 && portrait.colors[0][0]>10,
      'Монтаж: вертикальная канва, размытый фон, дисперсия, зерно и температура')
    const snapshot=await (await fetch(base+'/api/state?doc=montage')).json()
    const data=snapshot.snapshot.data
    data.shots=Array.from({length:60},(_,i)=>({...data.shots[0],key:`full-${i}`}))
    const write=await fetch(base+'/api/state',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({doc:'montage',data,baseRev:snapshot.snapshot.rev})})
    const full=await get()
    check(write.ok && full.shots.length===60 && (await raw('duplicate_montage_clip',{key:'full-0'})).isError &&
      (await raw('split_montage_clip',{key:'full-0',at:1})).isError && (await get()).revision===full.revision,
      'Монтаж: лимит шотов исключает потерю последнего клипа при дублировании и разрезе')
  } finally {
    globalThis.fetch=origFetch
    process.chdir(cwd)
    for(const name of ['MONTAGE_AUDIO_DIR','FFMPEG_PATH']) {
      if(prevEnv[name]===undefined)delete process.env[name]
      else process.env[name]=prevEnv[name]
    }
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3})
  }
}
