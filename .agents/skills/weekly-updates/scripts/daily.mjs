import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { scan, incomplete } from './scan.mjs'
import { advance } from './notify.mjs'
import { flush } from './outbox.mjs'

const read = file=>JSON.parse(readFileSync(file,'utf8'))
const weeklyCycle=7*24*60*60*1000
function write(file,value) {
  writeFileSync(file+'.next',JSON.stringify(value),{mode:0o600,flush:true})
  renameSync(file+'.next',file)
}

// Send neither PC approvals nor free-form notes or check output to the Pi.
export function bundle(owners,evidence,baseline,initial=baseline) {
  if (initial.mode!=='monitor' || incomplete(initial) || !(Date.parse(initial.started)<=Date.parse(baseline.started)))
    throw Error('Invalid initial observation')
  if (baseline.mode!=='monitor' || incomplete(baseline)) throw Error('Incomplete baseline')
  const flags={}, repos=[], approved=[]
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
    const {id,slug,status,archived,fork}=r
    repos.push({id,slug,status,archived,fork,private:r.private})
    flags[r.id]=seen.alertsEnabled
  }
  if (!active.size || active.size!==baseline.repos.length) throw Error('Scope mismatch')
  const records=evidence.filter(x=>active.has(x.id)).map(x=>({
    id:x.id,number:x.number,sha:x.sha,manual:x.manual===true,expected:x.expected,
    targets:x.targets.map(t=>({target:t.target,result:t.result,checkedAt:t.checkedAt,
      proof:t.proof?.trim()?'recorded':undefined}))
  }))
  const seed={mode:'monitor',started:initial.started,issues:[],excluded:baseline.excluded,
    repos:initial.repos.filter(r=>active.has(r.id)).map(r=>({
      id:r.id,errors:[],prs:r.prs.map(p=>({number:p.number,headRefOid:p.headRefOid,
        isDraft:p.isDraft,reviewDecision:p.reviewDecision,checks:p.checks})),
      alerts:r.alerts?.map(a=>({number:a.number,severity:a.severity}))??null,
      delivery:r.delivery?.map(p=>({number:p.number,sha:p.sha,status:p.status,
        targets:p.targets?.map(t=>({target:t.target,result:t.result}))}))
    }))}
  return {registry:{repos,approved},synced:baseline.started,flags,evidence:records,seed}
}

export async function poll(config,prior,now,collect=scan) {
  const {registry,evidence,seed,flags,synced}=config
  const age=Date.parse(now)-Date.parse(synced)
  if (!(age>=0) || (prior && Date.parse(synced)<Date.parse(prior.source)))
    throw Error('Invalid PC baseline')
  const stale=age>=weeklyCycle
  const initial=prior?.notifications ?? advance(null,seed,seed.started)
  let current
  try {
    current=await collect({registry,flags,mode:'monitor',previous:prior?.snapshot,
      evidence:stale ? evidence.map(x=>({...x,targets:[]})) : evidence})
    if (stale) current.issues.push('pc-sync-expired')
  } catch {
    current=null
  }
  return {source:synced,attempt:now,success:current&&!incomplete(current)?now:prior?.success??null,
    snapshot:current??prior?.snapshot??null,notifications:advance(initial,current,now)}
}

export function summary(state) {
  const {source,attempt,success,snapshot,notifications}=state
  return {source,attempt,success,observed:snapshot?.started??null,
    repositories:snapshot?.repos.length??null,issues:snapshot?.issues.length??null,
    unsent:notifications.queue.map(({id,kind,status,createdAt,retryAt})=>({id,kind,status,createdAt,retryAt}))}
}

async function main() {
  if (process.argv[2]==='--export' && [4,5].includes(process.argv.length)) {
    const input=bundle(read('.reports/weekly-owners.json'),read('.reports/weekly-delivery.json'),read(process.argv[3]),process.argv[4]?read(process.argv[4]):undefined)
    console.log(JSON.stringify(input))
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
  const token=readFileSync(join(credentials,'github'),'utf8').trim()
  if (!token) throw Error('Missing credential')
  process.env.GH_TOKEN=token
  const old=existsSync(statePath)?read(statePath):null
  const state=await poll(config,old,new Date().toISOString())
  delete process.env.GH_TOKEN
  const save=()=>write(statePath,state)
  save()
  const hook=join(credentials,'discord')
  if (existsSync(hook)) await flush(state.notifications,readFileSync(hook,'utf8').trim(),save)
  console.log(JSON.stringify(summary(state)))
  if (state.success!==state.attempt) process.exitCode=2
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(()=>{console.error('Monitor failed. Check the local state and service configuration.');process.exitCode=1})
