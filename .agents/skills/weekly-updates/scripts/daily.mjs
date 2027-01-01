import { unlinkSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, delta, digest, install } from './sync.mjs'
import { createApp } from './app.mjs'
import { scan, incomplete } from './scan.mjs'
import { advance } from './notify.mjs'
import { flush } from './outbox.mjs'

const read = file=>JSON.parse(readFileSync(file,'utf8'))
function write(file,value) {
  writeFileSync(file+'.next',JSON.stringify(value),{mode:0o600,flush:true})
  renameSync(file+'.next',file)
}

// Send neither PC approvals nor free-form notes or check output to the Pi.
export function bundle(owners,evidence,baseline,initial=baseline) {
  if (new Set(owners.repos.map(r=>r.id)).size!==owners.repos.length) throw Error('Duplicate owner')
  if (initial.mode!=='monitor' || incomplete(initial) || !(Date.parse(initial.started)<=Date.parse(baseline.started)))
    throw Error('Invalid initial observation')
  if (baseline.mode!=='monitor' || incomplete(baseline)) throw Error('Incomplete baseline')
  const flags={}, checks={}, repos=[], approved=[]
  const active=new Set()
  for (const r of owners.repos) {
    if (r.status==='ended') {
      repos.push({id:r.id,status:'ended'})
      continue
    }
    const seen=baseline.repos.find(x=>x.id===r.id)
    if (r.status!=='active'||active.has(r.id)||r.archived!==false||!seen ||
        ['slug','private','fork','archived'].some(k=>seen[k]!==r[k]) ||
        typeof seen.alertsEnabled!=='boolean') throw Error('Unverified scope')
    active.add(r.id)
    const {id,slug,status,archived,fork,revision}=r
    repos.push({id,slug,status,archived,fork,private:r.private,...(revision?{revision}:{})})
    checks[id]={at:baseline.started,configOid:seen.configOid??null}
    flags[r.id]=seen.alertsEnabled
  }
  if (!active.size || baseline.repos.some(x=>!active.has(x.id)&&!baseline.audit?.includes('new:'+x.id))) throw Error('Scope mismatch')
  const records=evidence.filter(x=>active.has(x.id)).map(x=>({
    id:x.id,number:x.number,sha:x.sha,manual:x.manual===true,expected:x.expected,
    targets:x.targets.map(t=>({target:t.target,result:t.result,checkedAt:t.checkedAt,version:t.version,
      proof:t.proof?.trim()?'recorded':undefined}))
  }))
  const seed={mode:'monitor',started:initial.started,issues:[],audit:initial.audit??[],excluded:baseline.excluded,
    repos:initial.repos.filter(r=>active.has(r.id)).map(r=>({
      id:r.id,errors:[],prs:r.prs.map(p=>({number:p.number,headRefOid:p.headRefOid,
        isDraft:p.isDraft,reviewDecision:p.reviewDecision,checks:p.checks})),
      alerts:r.alerts?.map(a=>({number:a.number,severity:a.severity}))??null,
      delivery:r.delivery?.map(p=>({number:p.number,sha:p.sha,status:p.status,
        targets:p.targets?.map(t=>({target:t.target,result:t.result}))}))
    }))}
  return {registry:{repos,approved},synced:baseline.started,checks,flags,evidence:records,seed}
}

export async function poll(config,prior,now,collect=scan) {
  const {registry,evidence,seed,flags,synced}=config
  const age=Date.parse(now)-Date.parse(synced)
  if (!(age>=0) || (prior && Date.parse(synced)<Date.parse(prior.source)))
    throw Error('Invalid PC baseline')
  const baseline=()=>advance(null,seed,seed.started)
  const initial=prior?.notifications ? {...prior.notifications,audit:prior.notifications.audit??baseline().audit} : baseline()
  let current
  try {
    current=await collect({registry,flags,checks:config.checks,mode:'monitor',previous:prior?.snapshot,evidence})
  } catch {
    current=null
  }
  return {source:synced,unavailable:!current,attempt:now,success:current&&!incomplete(current)?now:prior?.success??null,
    snapshot:current??prior?.snapshot??null,notifications:advance(initial,current,now,{fromSeed:!prior?.notifications})}
}

export function summary(state) {
  const {source,attempt,success,snapshot,notifications}=state
  return {source,attempt,success,observed:snapshot?.started??null,
    repositories:state.unavailable?null:snapshot?.repos.length??null,
    issues:state.unavailable?null:snapshot?.issues.length??null,
    unavailable:!!state.unavailable,audit:snapshot?.audit?.length??null,
    failed:snapshot?.repos.filter(r=>r.errors.length).length??null,
    unsent:notifications.queue.map(({id,kind,status,createdAt,retryAt,sent,pages})=>
      ({id,kind,status,createdAt,retryAt,sent:sent??0,total:pages?.length??1}))}
}

// A quarantined repository must not prevent unrelated evidence from reaching the Pi.
export function prepare(base,owners,evidence,observation,ids=[]) {
  if(!ids.length) return bundle(owners,evidence,observation)
  const selected=new Set(ids)
  const repos=owners.repos.filter(r=>selected.has(r.id))
  if(repos.length!==selected.size || observation.mode!=='monitor' ||
    ids.some(id=>!Number.isSafeInteger(id)||id<=0)) throw Error('Invalid selection')
  const next=structuredClone(base)
  next.synced=observation.started
  next.checks??={}
  for(const r of repos) {
    const id=r.id
    const rows=observation.repos.filter(x=>x.id===id)
    const subset={...observation,issues:[],repos:rows}
    next.registry.repos=next.registry.repos.filter(x=>x.id!==id)
    next.evidence=next.evidence.filter(x=>x.id!==id)
    if(r.status==='ended') {
      if(!observation.excluded.includes(id)||rows.length) throw Error('Unconfirmed retirement')
      next.registry.repos.push({id,status:'ended'})
      delete next.flags[id]
      delete next.checks[id]
      continue
    }
    if(rows.length!==1 || observation.missing?.includes(id)) throw Error('Incomplete observation')
    const one=bundle({repos:[r]},evidence,subset)
    next.registry.repos.push(one.registry.repos[0])
    next.evidence.push(...one.evidence)
    next.flags[id]=one.flags[id]
    next.checks[id]=one.checks[id]
  }
  return next
}

async function checkedInput(path,ids=[]) {
  const {checkLocalRoutes}=await import('./routes.mjs')
  const owners=read('.reports/weekly-owners.json')
  const evidence=read('.reports/weekly-delivery.json')
  const observation=read(path)
  if (checkLocalRoutes(owners,evidence,observation,ids).length) throw Error('Unverified routes')
  return [owners,evidence,observation]
}

async function main() {
  if (process.argv[2]==='--export' && [4,5].includes(process.argv.length)) {
    const input=bundle(...await checkedInput(process.argv[3]),process.argv[4]?read(process.argv[4]):undefined)
    console.log(JSON.stringify(input))
    return
  }
  if(process.argv[2]==='--apply' && process.argv.length===3) {
    console.log(install('/etc/weekly-updates/input.json',read(0)))
    return
  }
  if(process.argv[2]==='--stage' && process.argv.length>=5) {
    const base=read(process.argv[3])
    const ids=process.argv.slice(5).map(Number)
    const next=prepare(base,...await checkedInput(process.argv[4],ids),ids)
    const patch=delta(base,next)
    if(patch.records.length) {
      const file=process.argv[3]+'.pending'
      writeFileSync(file,JSON.stringify(patch),{mode:0o600,flag:'wx',flush:true})
      console.log(digest(apply(base,patch)))
    } else console.log('No changes')
    return
  }
  if(process.argv[2]==='--ack' && process.argv.length===5) {
    const file=process.argv[3]
    const next=apply(read(file),read(file+'.pending'))
    if(digest(next)!==process.argv[4]) throw Error('Unconfirmed receipt')
    write(file,next)
    unlinkSync(file+'.pending')
    return
  }
  const statePath=join(process.env.STATE_DIRECTORY,'state.json')
  if (process.argv[2]==='--status') {
    console.log(JSON.stringify(summary(read(statePath))))
    return
  }
  if (process.argv.length!==2) throw Error('Invalid arguments')
  const config=read('/etc/weekly-updates/input.json')
  const credentials=process.env.CREDENTIALS_DIRECTORY
  const old=existsSync(statePath)?read(statePath):null
  const state=await poll(config,old,new Date().toISOString(),args=>{
    const app=createApp({...read('/etc/weekly-updates/app.json'),owner:'AllegroMoltoV',
      privateKey:readFileSync(join(credentials,'app-key'))})
    return scan({...args,app})
  })
  const save=()=>write(statePath,state)
  save()
  const hook=join(credentials,'discord')
  if (existsSync(hook)) await flush(state.notifications,readFileSync(hook,'utf8').trim(),save)
  console.log(JSON.stringify(summary(state)))
  if (state.success!==state.attempt) process.exitCode=2
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(()=>{console.error('Monitor failed. Check the local state and service configuration.');process.exitCode=1})
