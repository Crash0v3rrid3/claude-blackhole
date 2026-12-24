// Dependency-free retrieval: BM25, rule-based concept expansion, and hashed
// character-trigram vectors. No models, embeddings service, or network calls.
import { searchTokens } from './text.ts'
import type { Row } from './archive-v1.ts'
const STOP=new Set('a an and are as at be been but by for from has have in is it of on or that the this to was were will with you your i we they'.split(' '))
const CONCEPTS:Record<string,string[]>={
  database:['database','db','persistence','datastore','storage layer'],
  readonly:['read-only','read only','readonly','immutable','no database writes','no writes'],
  ttl:['ttl','time to live','expiry','expiration','expires','cache lifetime'],
  auth:['auth','authentication','login','sign-in','signin','credentials'],
  deploy:['deploy','deployment','release','rollout','shipping'],
  concurrency:['concurrency','parallel','concurrent','race condition','race'],
  retry:['retry','retries','re-attempt','backoff','repeat request'],
  error:['error','failure','failed','exception','panic','crash'],
  test:['test','tests','testing','spec','assertion'],
  performance:['performance','latency','speed','throughput','response time'],
  config:['config','configuration','settings','preferences'],
  delete:['delete','remove','erase','purge','deletion'],
  rollback:['rollback','revert','undo','restore'],
  cost:['cost','billing','price','expense','token consumption'],
  security:['security','protection','hardening','safety','secure'],
}
const escapeRe=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
const concepts=(s:string)=>{
  const lower=s.toLowerCase(), out:string[]=[]
  for(const [name,words] of Object.entries(CONCEPTS))
    if(words.some(w=>new RegExp('(?:^|[^a-z0-9])'+escapeRe(w)+'(?:$|[^a-z0-9])','i').test(lower)))out.push('@'+name)
  return out
}
const tokenize=(s:string)=>searchTokens(s).filter(t=>!STOP.has(t))
const hash=(s:string)=>{let h=2166136261;for(let i=0;i<s.length;i++)h=Math.imul(h^s.charCodeAt(i),16777619);return h>>>0}
const DIMS=512
function vector(terms:Iterable<string>):[number,number][] {
  const bins=new Float64Array(DIMS)
  for(const word of terms){
    if(word.startsWith('@'))continue
    const t='^'+word+'$'
    // Very long identifiers still have their beginning/end represented; exact
    // lexical indexing below retains the entire identifier.
    for(let i=0;i<Math.min(t.length-2,256);i++){
      const h=hash(t.slice(i,i+3));bins[h%DIMS]!+=(h&512)?1:-1
    }
  }
  const norm=Math.sqrt(bins.reduce((n,v)=>n+v*v,0))||1
  return Array.from(bins.entries()).filter(([,v])=>v!==0).map(([i,v])=>[i,Math.round(v/norm*10000)/10000])
}
export function searchable(row:Row):string {
  const m=row.message
  return [m.text,...m.toolUses.map(t=>[t.tool,JSON.stringify(t.input),t.text,JSON.stringify(t.result??'')].join('\n')),...(m.toolResults??[]).map(t=>[t.text,JSON.stringify(t.result??'')].join('\n'))].join('\n')
}
export type Doc={id:string;index:number;role:string;length:number;terms:[string,number][];vector:[number,number][];concepts:string[];preview:string}
export function indexRow(row:Row):Doc{
  const content=searchable(row), counts=new Map<string,number>()
  for(const term of tokenize(content))counts.set(term,(counts.get(term)??0)+1)
  const c=concepts(content)
  return {id:row.id,index:row.index,role:row.message.role,length:[...counts.values()].reduce((n,v)=>n+v,0),terms:[...counts],vector:vector(counts.keys()),concepts:c,preview:content.slice(0,160).replace(/\s+/g,' ')}
}
export const buildIndex=(rows:readonly Row[])=>rows.map(indexRow)
export type Hit={doc:Doc;score:number;lexical:number;concept:number;vector:number}
export class HybridIndex{
  readonly docs:readonly Doc[]
  private readonly postings=new Map<string,Map<number,number>>()
  private readonly avg:number
  constructor(docs:readonly Doc[]){
    this.docs=docs
    this.avg=docs.reduce((s,d)=>s+d.length,0)/Math.max(1,docs.length)||1
    for(let i=0;i<docs.length;i++)for(const [term,tf] of docs[i]!.terms){let p=this.postings.get(term);if(!p)this.postings.set(term,p=new Map());p.set(i,tf)}
  }
  search(query:string,limit=40):Hit[]{
    const words=[...new Set(tokenize(query))], qConcepts=concepts(query), qVector=new Map(vector(words))
    if(words.length===0&&qConcepts.length===0)return []
    const lex=new Map<number,number>(), k1=1.2,b=.75
    for(const word of words){
      const p=this.postings.get(word);if(!p)continue
      const idf=Math.log(1+(this.docs.length-p.size+.5)/(p.size+.5))
      for(const [i,tf] of p){const d=this.docs[i]!;lex.set(i,(lex.get(i)??0)+idf*tf*(k1+1)/(tf+k1*(1-b+b*d.length/this.avg)))}
    }
    const hits:Hit[]=[]
    for(let i=0;i<this.docs.length;i++){
      const doc=this.docs[i]!, lexical=lex.get(i)??0
      const concept=qConcepts.filter(c=>doc.concepts.includes(c)).length/Math.max(1,qConcepts.length)
      // Signed hash cosine. Ignore weak vector-only collisions.
      const similarity=Math.max(0,doc.vector.reduce((s,[n,v])=>s+v*(qVector.get(n)??0),0))
      if(!lexical&&!concept&&similarity<.42)continue
      const score=lexical+2.2*concept+.65*similarity
      hits.push({doc,score,lexical,concept,vector:similarity})
    }
    return hits.sort((a,b)=>b.score-a.score||b.doc.index-a.doc.index).slice(0,limit)
  }
}
