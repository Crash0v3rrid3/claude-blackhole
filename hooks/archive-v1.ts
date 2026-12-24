// Append-only, sealed-manifest archive. Only epochs reachable from the installed
// summary are authoritative; abandoned attempts do not affect active history.
import { estimateTokens } from './text.ts'
import { sha256 } from './hash.ts'
import type { SessionMessage } from 'claude-code'

export type Row = { index: number; id: string; message: SessionMessage }
export type BlobRef = { parts: number; chars: number; checksum: string }
export type Io = {
  read(path:string):Promise<string>; write(path:string,text:string):Promise<void>; exists(path:string):Promise<boolean>
  // A version is an opaque positive safe integer, or 0 when absent. Archive
  // publication requires the host's cross-session conditional write, not a
  // check followed by an ordinary write.
  version(path:string):Promise<number>
  writeIfVersion(path:string,text:string,version:number):Promise<boolean>
}
export type Pack = { start:number; count:number; blob:BlobRef }
export type Epoch = { version:1; id:string; parent:string|null; start:number; count:number; packs:Pack[]; index:BlobRef; state:BlobRef; before:number; after:number; createdAt:number; reason:string; summaryHash:string }
export const MARKER = /^\[blackhole hardened v1: ([a-f0-9]{24})\]\n/
export const isEpochId = (v:string) => /^[a-f0-9]{24}$/.test(v)
// IDs are 96-bit truncated SHA-256; blob integrity uses full SHA-256.
export const digest = (s:string) => sha256(s).slice(0,24)
export function parentOf(messages:readonly SessionMessage[]):string|null {
  // Candidate only: use Archive.activeChain to prove the first row is an installed
  // summary. Later quoted markers are data, not parent candidates.
  return messages[0]?.text.match(MARKER)?.[1] ?? null
}
export function payload(messages:readonly SessionMessage[], parent:string|null=null):readonly SessionMessage[] {
  // Callers must supply a verified parent to omit the synthetic handoff.
  return parent&&parentOf(messages)===parent ? messages.slice(1) : messages
}
export function installSummary(template:string,id:string):string{
  if(template.match(MARKER)?.[1]!=='0'.repeat(24)||!isEpochId(id))throw Error('invalid summary template')
  return template.replace(MARKER,'[blackhole hardened v1: '+id+']\n')
}
export function rowsFor(messages:readonly SessionMessage[], parent:string|null, start:number):Row[] {
  // Convert exactly the supplied rows; marker detection never removes data here.
  return messages.map((message,i)=> {
    // Ordinal + parent epoch distinguishes identical turns after different compactions.
    // Opaque engine handles/UUIDs may differ between preview and compact reads.
    const {handle:_h,uuid:_u,...stable}=message
    return {index:start+i,id:digest((parent??'root')+':'+i+':'+JSON.stringify(stable)),message}
  })
}
const PART_CHARS=160_000, PACK_CHARS=300_000, WRITE_RETRIES=8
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
const hashSummary=(text:string)=>sha256(json(text))
const isChecksum=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const validBlob=(ref:BlobRef)=>ref&&Number.isSafeInteger(ref.parts)&&ref.parts>=1&&ref.parts<=100_000&&Number.isSafeInteger(ref.chars)&&ref.chars>=0&&isChecksum(ref.checksum)
const base=(id:string)=>{if(!isEpochId(id))throw Error('invalid epoch id');return 'epochs/'+id}
export class Archive {
  readonly io:Io
  constructor(io:Io){this.io=io}
  private async version(path:string):Promise<number>{
    const v=await this.io.version(path)
    if(!Number.isSafeInteger(v)||v<0)throw Error('archive conditional-write version unavailable: '+path)
    return v
  }
  private async set(path:string,text:string,version:number):Promise<boolean>{
    const set=await this.io.writeIfVersion(path,text,version)
    if(typeof set!=='boolean')throw Error('archive conditional-write result unavailable: '+path)
    return set
  }
  private async ensurePart(path:string,text:string,sealPath?:string):Promise<void>{
    for(let attempt=0;attempt<WRITE_RETRIES;attempt++){
      // Stat BEFORE read: a failed writer may expose a partial file. Any
      // successful competing conditional write changes the observed version,
      // so a stale repair cannot replace its complete file.
      const version=await this.version(path)
      if(version>0){
        const old=await this.io.read(path)
        if(old===text)return
        if(old.length>=text.length||!text.startsWith(old))throw Error('archive checksum mismatch: '+path)
      }
      // Missing or truncated data can only be repaired before sealing. A
      // writer sealing concurrently must first finish that very part; the
      // stale conditional write below will then miss rather than overwrite it.
      if(sealPath&&await this.io.exists(sealPath)){
        if(await this.version(path)!==version)continue
        throw Error('sealed archive blob unavailable: '+path)
      }
      if(await this.set(path,text,version)){
        if(await this.io.read(path)!==text)throw Error('archive write verification failed: '+path)
        return
      }
    }
    throw Error('archive write contention: '+path)
  }
  private async writeBlob(path:string, value:unknown,sealPath:string):Promise<BlobRef>{
    const data=json(value), parts=split(data), ref={parts:parts.length,chars:data.length,checksum:sha256(data)}
    for(let i=0;i<parts.length;i++)await this.ensurePart(path+'.'+i,parts[i]!,sealPath)
    // Verify bytes before a manifest can reference this data.
    await this.readBlob(path,ref)
    return ref
  }
  async readBlob<T>(path:string,ref:BlobRef):Promise<T>{
    if(!validBlob(ref))throw Error('invalid blob metadata')
    const parts:string[]=[]
    for(let i=0;i<ref.parts;i++)parts.push(await this.io.read(path+'.'+i))
    const data=parts.join('')
    if(data.length!==ref.chars||sha256(data)!==ref.checksum)throw Error('archive checksum mismatch: '+path)
    return JSON.parse(data) as T
  }
  private parseManifest(id:string,raw:string):Epoch{
    const m=JSON.parse(raw) as Epoch
    if(!m||m.version!==1||m.id!==id||(m.parent!==null&&(typeof m.parent!=='string'||!isEpochId(m.parent)))||!Number.isSafeInteger(m.start)||!Number.isSafeInteger(m.count)||m.start<0||m.count<1||!Array.isArray(m.packs)||!validBlob(m.index)||!validBlob(m.state)||!isChecksum(m.summaryHash)||!Number.isSafeInteger(m.before)||m.before<0||!Number.isSafeInteger(m.after)||m.after<0||!Number.isFinite(m.createdAt)||typeof m.reason!=='string')throw Error('invalid manifest')
    let start=m.start
    for(const p of m.packs){if(!p||p.start!==start||!Number.isSafeInteger(p.count)||p.count<1||!validBlob(p.blob))throw Error('invalid archive pack');start+=p.count}
    if(!Number.isSafeInteger(start)||start!==m.start+m.count)throw Error('invalid archive count')
    return m
  }
  async manifest(id:string):Promise<Epoch>{
    const path=base(id),raw=await this.io.read(path+'/manifest.json')
    if(!await this.io.exists(path+'/manifest.sha256'))throw Error('archive manifest has no verified seal: '+id)
    const seal=await this.io.read(path+'/manifest.sha256')
    if(seal!==sha256(raw))throw Error('archive manifest checksum mismatch: '+id)
    return this.parseManifest(id,raw)
  }
  async activeChain(messages:readonly SessionMessage[]):Promise<Epoch[]>{
    const parent=parentOf(messages)
    if(!parent){
      if(messages[0]?.text.startsWith('[blackhole hardened v1:'))throw Error('invalid installed summary marker')
      return []
    }
    const chain=await this.chain(parent),tail=chain.at(-1)!
    // The synthetic handoff is the only row that may be omitted. Host-generated
    // handles and UUIDs can change, but no added tool evidence may disappear.
    const {text,role,toolUses,toolResults,handle:_h,uuid:_u,...extra}=messages[0]!
    if(role!=='user'||!Array.isArray(toolUses)||toolUses.length!==0||(toolResults!==undefined&&(!Array.isArray(toolResults)||toolResults.length!==0))||Object.keys(extra).length!==0||hashSummary(text)!==tail.summaryHash)
      throw Error('installed summary marker does not match archived summary: '+parent)
    return chain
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
  async verify<T>(epoch:Epoch):Promise<T>{
    // Do not use recall's in-process caches to establish integrity for a new
    // compaction: every reachable blob must still exist and match its checksum.
    for(let i=0;i<epoch.packs.length;i++)await this.pack(epoch,i)
    await this.index(epoch)
    return this.state<T>(epoch)
  }
  async commit<T,S>(args:{parent:string|null;rows:Row[];index:T;state:S;summary:string;before:number;after:number;createdAt:number;reason:string}):Promise<Epoch>{
    const {parent,rows,index,state,summary,before,after,createdAt,reason}=args
    // All same-ID writers must agree on the blob bytes (including the
    // index) as well as the handoff template. Otherwise a partial-prefix
    // repair could mistake another algorithm's complete data for its own
    // interrupted output. The stored v1 manifest/read format is unchanged.
    const id=digest(json([parent,rows,state,summary,before,after,sha256(json(index))]))
    const path=base(id), start=rows[0]?.index??0
    if(!rows.length||parent===id)throw Error('invalid archive commit')
    const summaryHash=hashSummary(installSummary(summary,id))
    const manifestPath=path+'/manifest.json', sealPath=path+'/manifest.sha256'
    for(let attempt=0;attempt<WRITE_RETRIES;attempt++){
      // This version must precede the read and all later writes. A losing
      // writer reads/verifies the winning manifest after a CAS miss; its
      // createdAt/reason can never replace the winner's metadata.
      const version=await this.version(manifestPath)
      if(version>0){
        const raw=await this.io.read(manifestPath)
        let old:Epoch|undefined
        try{old=this.parseManifest(id,raw)}catch{/* partial or corrupt manifest */}
        if(old){
          if(old.parent!==parent||old.start!==start||old.count!==rows.length||old.before!==before||old.after!==after||old.summaryHash!==summaryHash)throw Error('archive id collision')
          let offset=0
          for(let i=0;i<old.packs.length;i++){
            const batch=await this.pack(old,i)
            if(json(batch)!==json(rows.slice(offset,offset+batch.length)))throw Error('archive id collision')
            offset+=batch.length
          }
          if(json(await this.state(old))!==json(state)||json(await this.index(old))!==json(index))throw Error('archive id collision')
          // A valid manifest is never rewritten. Seal attempts use only the
          // exact winning bytes, and the seal itself is conditional too.
          await this.ensurePart(sealPath,sha256(raw))
          if(json(await this.manifest(id))!==json(old))throw Error('manifest verification failed')
          return old
        }
      }
      if(await this.io.exists(sealPath)){
        if(await this.version(manifestPath)!==version)continue
        throw Error('sealed archive manifest unavailable: '+id)
      }
      const packs:Pack[]=[]
      let batch:Row[]=[], length=2
      const flush=async()=>{if(!batch.length)return;const blob=await this.writeBlob(path+'/pack-'+packs.length,batch,sealPath);packs.push({start:batch[0]!.index,count:batch.length,blob});batch=[];length=2}
      for(const row of rows){const n=json(row).length+1;if(batch.length&&length+n>PACK_CHARS)await flush();batch.push(row);length+=n}
      await flush()
      const indexRef=await this.writeBlob(path+'/index',index,sealPath), stateRef=await this.writeBlob(path+'/state',state,sealPath)
      const m:Epoch={version:1,id,parent,start,count:rows.length,packs,index:indexRef,state:stateRef,before,after,createdAt,reason,summaryHash}
      const raw=json(m)
      this.parseManifest(id,raw)
      // Recover only an absent or malformed unsealed manifest at its
      // observed version; never overwrite a complete concurrent manifest.
      if(!await this.set(manifestPath,raw,version))continue
      if(await this.io.read(manifestPath)!==raw)throw Error('manifest verification failed')
      await this.ensurePart(sealPath,sha256(raw))
      if(json(await this.manifest(id))!==raw)throw Error('manifest verification failed')
      return m
    }
    throw Error('archive manifest write contention: '+id)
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
