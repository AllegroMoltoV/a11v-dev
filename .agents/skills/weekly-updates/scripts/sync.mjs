import { createHash } from 'node:crypto'
import { openSync, closeSync, fchownSync, fchmodSync, fsyncSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const valid=id=>Number.isSafeInteger(id)&&id>0
function row(input,id) {
  const repo=input.registry.repos.find(r=>r.id===id)
  if(!repo) return null
  return {repo,enabled:input.flags[id],audit:input.checks?.[id],
    evidence:input.evidence.filter(e=>e.id===id)}
}

// Only an explicit decision can retire an ID. Discovery and notification state live elsewhere.
export function delta(base,next) {
  if(!(Date.parse(next.synced)>Date.parse(base.synced))) throw Error('Stale observation')
  const ids=new Set(next.registry.repos.map(r=>r.id))
  if(base.registry.repos.some(r=>!ids.has(r.id)) || ids.size!==next.registry.repos.length)
    throw Error('Missing or duplicate decision')
  const records=[]
  for(const id of ids) {
    const before=row(base,id),after=row(next,id)
    if(after.repo.status==='active' && (after.repo.revision??0)<(before?.repo.revision??0))
      throw Error('Stale decision')
    if(before?.audit && after.audit) before.audit={...before.audit,at:after.audit.at}
    if(!isDeepStrictEqual(JSON.parse(JSON.stringify(before)),JSON.parse(JSON.stringify(after)))) records.push(after)
  }
  return {base:digest(base),synced:next.synced,records}
}

export function apply(base,patch) {
  if(base.lastPatch===digest(patch)) return base
  if(patch.base!==digest(base)||!(Date.parse(patch.synced)>Date.parse(base.synced))||
     Date.parse(patch.synced)>Date.now()||!patch.records.length) throw Error('Stale or conflicting update')
  const next=structuredClone(base)
  const ids=new Set()
  next.checks??={}
  for(const {repo,enabled,audit,evidence} of patch.records) {
    const {id,status}=repo
    if(!valid(id)||ids.has(id)||!['active','ended'].includes(status)||
       !Array.isArray(evidence)||evidence.some(e=>e.id!==id)) throw Error('Invalid decision')
    ids.add(id)
    if(status==='active') {
      if(!/^[\w.-]+$/.test(repo.slug)||typeof repo.private!=='boolean'||typeof repo.fork!=='boolean'||
         repo.archived!==false||typeof enabled!=='boolean'||!audit||audit.at!==patch.synced)
        throw Error('Unaudited decision')
      next.flags[id]=enabled
      next.checks[id]=audit
    } else {
      if(evidence.length) throw Error('Retired evidence')
      delete next.flags[id]
      delete next.checks[id]
    }
    next.registry.repos=next.registry.repos.filter(r=>r.id!==id).concat(repo)
    next.evidence=next.evidence.filter(e=>e.id!==id).concat(evidence)
  }
  next.registry.approved=[]
  next.synced=patch.synced
  next.lastPatch=digest(patch)
  return next
}

// The root-owned input and its lock are separate from the service-owned state.
export function install(file,patch) {
  const lock=file+'.lock'
  const fd=openSync(lock,'wx',0o600)
  try {
    const base=JSON.parse(readFileSync(file,'utf8'))
    const next=apply(base,patch)
    if(next!==base) {
      const info=statSync(file)
      const tmp=file+'.next'
      const out=openSync(tmp,'wx',0o600)
      try {
        writeFileSync(out,JSON.stringify(next))
        if(process.platform!=='win32') fchownSync(out,info.uid,info.gid)
        fchmodSync(out,info.mode&0o640)
        fsyncSync(out)
      } finally { closeSync(out) }
      renameSync(tmp,file)
    }
    return digest(next)
  } finally { closeSync(fd); unlinkSync(lock) }
}
