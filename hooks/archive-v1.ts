// Append-only, manifest-last archive. Only epochs reachable from the installed
// summary are authoritative; abandoned attempts do not affect active history.
import { estimateTokens } from './text.ts'
import { sha256 } from './hash.ts'
import type { SessionMessage } from 'claude-code'

export type Row = { index: number; id: string; message: SessionMessage }
export type BlobRef = { parts: number; chars: number; checksum: string }
export type Io = { read(path:string):Promise<string>; write(path:string,text:string):Promise<void>; exists(path:string):Promise<boolean> }
export type Pack = { start:number; count:number; blob:BlobRef }
export type Epoch = { version:1; id:string; parent:string|null; start:number; count:number; packs:Pack[]; index:BlobRef; state:BlobRef; before:number; after:number; createdAt:number; reason:string }
export const MARKER = /^\[blackhole hardened v1: ([a-f0-9]{24})\]\n/
export const isEpochId = (v:string) => /^[a-f0-9]{24}$/.test(v)
// IDs are 96-bit truncated SHA-256; blob integrity uses full SHA-256.
export const digest = (s:string) => sha256(s).slice(0,24)
export function parentOf(messages:readonly SessionMessage[]):string|null {
  // Only the first row may be an installed summary; later quoted markers are data.
  return messages[0]?.text.match(MARKER)?.[1] ?? null
}
export function payload(messages:readonly SessionMessage[]):readonly SessionMessage[] {
  return parentOf(messages) ? messages.slice(1) : messages
}
export function rowsFor(messages:readonly SessionMessage[], parent:string|null, start:number):Row[] {
  return payload(messages).map((message,i)=> {
    // Ordinal + parent epoch distinguishes identical turns after different compactions.
    // Opaque engine handles/UUIDs may differ between preview and compact reads.
    const {handle:_h,uuid:_u,...stable}=message
    return {index:start+i,id:digest((parent??'root')+':'+i+':'+JSON.stringify(stable)),message}
  })
}
const PART_CHARS=160_000, PACK_CHARS=300_000
function split(s:string, max=PART_CHARS):string[] {
  const out:string[]=[]
  for(let i=0;i<s.length;){
    let end=Math.min(s.length,i+max)
    // Never split a surrogate pair across independently encoded files.
    if(end<s.length && /[\uD800-\uDBFF]/.test(s[end-1]!) && /[\uDC00-\uDFFF]/.test(s[end]!)) end--
    out.push(s.slice(i,end)); i=end
  }
  return out.length?out:['']
}
const json=(v:unknown)=>JSON.stringify(v)
const base=(id:string)=>{if(!isEpochId(id))throw Error('invalid epoch id');return 'epochs/'+id}
export class Archive {
  readonly io:Io
  constructor(io:Io){this.io=io}
  async writeBlob(path:string, value:unknown):Promise<BlobRef>{
    const data=json(value), parts=split(data), ref={parts:parts.length,chars:data.length,checksum:sha256(data)}
    for(let i=0;i<parts.length;i++)await this.io.write(path+'.'+i,parts[i]!)
    // Verify bytes before a manifest can reference this data.
    await this.readBlob(path,ref)
    return ref
  }
  async readBlob<T>(path:string,ref:BlobRef):Promise<T>{
    if(!Number.isSafeInteger(ref.parts)||ref.parts<1||ref.parts>100_000||!Number.isSafeInteger(ref.chars)||ref.chars<0||!/^[a-f0-9]{64}$/.test(ref.checksum))throw Error('invalid blob metadata')
    const parts:string[]=[]
    for(let i=0;i<ref.parts;i++)parts.push(await this.io.read(path+'.'+i))
    const data=parts.join('')
    if(data.length!==ref.chars||sha256(data)!==ref.checksum)throw Error('archive checksum mismatch: '+path)
    return JSON.parse(data) as T
  }
  async manifest(id:string):Promise<Epoch>{
    const m=JSON.parse(await this.io.read(base(id)+'/manifest.json')) as Epoch
    if(m.version!==1||m.id!==id||(m.parent!==null&&!isEpochId(m.parent))||!Number.isSafeInteger(m.start)||!Number.isSafeInteger(m.count)||m.start<0||m.count<0||!Array.isArray(m.packs))throw Error('invalid manifest')
    let start=m.start
    for(const p of m.packs){if(p.start!==start||!Number.isSafeInteger(p.count)||p.count<1)throw Error('invalid archive pack');start+=p.count}
    if(start!==m.start+m.count)throw Error('invalid archive count')
    return m
  }
  async chain(parent:string|null):Promise<Epoch[]>{
    const chain:Epoch[]=[], seen=new Set<string>()
    while(parent){if(seen.has(parent))throw Error('archive chain cycle');seen.add(parent);const m=await this.manifest(parent);chain.push(m);parent=m.parent}
    chain.reverse()
    let start=0
    for(const m of chain){if(m.start!==start)throw Error('archive chain discontinuity');start+=m.count}
    return chain
  }
  async state<T>(epoch:Epoch):Promise<T>{return this.readBlob(base(epoch.id)+'/state',epoch.state)}
  async index<T>(epoch:Epoch):Promise<T>{return this.readBlob(base(epoch.id)+'/index',epoch.index)}
  async pack(epoch:Epoch,i:number):Promise<Row[]>{
    const p=epoch.packs[i];if(!p)throw Error('archive pack missing')
    const rows=await this.readBlob<Row[]>(base(epoch.id)+'/pack-'+i,p.blob)
    if(rows.length!==p.count||rows.some((r,j)=>r.index!==p.start+j))throw Error('archive row discontinuity')
    return rows
  }
  async row(epoch:Epoch,index:number):Promise<Row|undefined>{
    const i=epoch.packs.findIndex(p=>index>=p.start&&index<p.start+p.count)
    if(i<0)return undefined
    const p=epoch.packs[i]!
    return (await this.pack(epoch,i))[index-p.start]
  }
  async commit<T,S>(args:{parent:string|null;rows:Row[];index:T;state:S;before:number;after:number;createdAt:number;reason:string}):Promise<Epoch>{
    const {parent,rows,index,state,before,after,createdAt,reason}=args
    const id=digest((parent??'root')+':'+json(rows)+':'+json(state)+':'+before+':'+after)
    const path=base(id), start=rows[0]?.index??0
    if(await this.io.exists(path+'/manifest.json')){
      const old=await this.manifest(id)
      if(old.parent!==parent||old.start!==start||old.count!==rows.length)throw Error('archive id collision')
      // Retry only trusts an existing epoch after checking every referenced blob.
      for(let i=0;i<old.packs.length;i++)await this.pack(old,i)
      await this.state(old);await this.index(old)
      return old
    }
    const packs:Pack[]=[]
    let batch:Row[]=[], length=2
    const flush=async()=>{if(!batch.length)return;const blob=await this.writeBlob(path+'/pack-'+packs.length,batch);packs.push({start:batch[0]!.index,count:batch.length,blob});batch=[];length=2}
    for(const row of rows){const n=json(row).length+1;if(batch.length&&length+n>PACK_CHARS)await flush();batch.push(row);length+=n}
    await flush()
    const indexRef=await this.writeBlob(path+'/index',index), stateRef=await this.writeBlob(path+'/state',state)
    const m:Epoch={version:1,id,parent,start,count:rows.length,packs,index:indexRef,state:stateRef,before,after,createdAt,reason}
    // Install the manifest last. A crash before this point leaves an unreachable orphan.
    await this.io.write(path+'/manifest.json',json(m))
    if(json(await this.manifest(id))!==json(m))throw Error('manifest verification failed')
    return m
  }
}
export function tokenEstimate(rows:readonly Row[]):number {
  const seen=new Set<string>();let n=0
  for(const {message:m} of rows){
    n+=estimateTokens(m.text??'')
    for(const t of m.toolUses){
      n+=estimateTokens(JSON.stringify(t.input??{}))
      if(!seen.has(t.tool_use_id)&&(t.text!==undefined||t.result!==undefined)){
        n+=estimateTokens(t.text??JSON.stringify(t.result??''));seen.add(t.tool_use_id)
      }
    }
    for(const t of m.toolResults??[]){if(!seen.has(t.tool_use_id)){n+=estimateTokens(t.text??JSON.stringify(t.result??''));seen.add(t.tool_use_id)}}
  }
  return n
}
