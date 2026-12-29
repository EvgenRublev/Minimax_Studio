import {NextRequest,NextResponse} from 'next/server'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {mkdir,unlink} from 'node:fs/promises'
import path from 'node:path'
import {getAppConfig} from '@/lib/app-config'
import {resolveFfmpeg} from '@/lib/thumb'
import {localRequestGuard} from '@/lib/local-request-guard'

// The browser supplies a rasterized PNG, never a path or FFmpeg arguments.
export async function POST(req:NextRequest){
  const blocked=localRequestGuard(req)
  if(blocked)return blocked
  const seconds=Number(req.nextUrl.searchParams.get('duration'))
  const length=Number(req.headers.get('content-length'))
  if(!(seconds>=.1 && seconds<=120 && length>24 && length<=20*1024*1024))return new NextResponse(null,{status:400})
  const data=Buffer.from(await req.arrayBuffer())
  if(data.length!==length || data.readUInt32BE(0)!==0x89504e47 || data.readUInt32BE(16)>4096 || data.readUInt32BE(20)>4096)return new NextResponse(null,{status:400})
  const ffmpeg=await resolveFfmpeg()
  if(!ffmpeg)return new NextResponse(null,{status:503})
  const dir=getAppConfig().outputDir,filename=`board_${randomUUID()}.mp4`
  await mkdir(dir,{recursive:true})
  const file=path.join(dir,filename)
  try{
    await new Promise<void>((resolve,reject)=>{
      const child=spawn(ffmpeg,['-v','error','-f','image2pipe','-c:v','png','-i','pipe:0','-vf','pad=ceil(iw/2)*2:ceil(ih/2)*2,tpad=stop_mode=clone:stop_duration='+seconds,'-t',String(seconds),'-r','24','-an','-c:v','libx264','-threads','2','-preset','veryfast','-tune','stillimage','-pix_fmt','yuv420p',file],{windowsHide:true,timeout:120000,stdio:['pipe','ignore','ignore']})
      child.on('error',reject);child.on('close',code=>code===0?resolve():reject())
      child.stdin.on('error',()=>{});child.stdin.end(data)
    })
    return NextResponse.json({filename,subfolder:''})
  }catch{await unlink(file).catch(()=>{});return new NextResponse(null,{status:500})}
}
