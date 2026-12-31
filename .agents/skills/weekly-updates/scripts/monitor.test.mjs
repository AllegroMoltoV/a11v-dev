import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorScope,scan } from './scan.mjs'
import { delivery } from './delivery.mjs'
import { apply,delta,install,digest } from './sync.mjs'
import { bundle,poll,prepare } from './daily.mjs'

const r={id:1,slug:'sample',fork:false,private:false,archived:false,branch:'main'}
const registry={repos:[{...r,status:'active'}],approved:[1]}
const initial='2026-12-01T10:00:00Z'
const later='2026-12-09T10:00:00Z'

test('monitor discovers public forks without write approval and quarantines other changes',()=>{
  const known={...registry,repos:[...registry.repos,{id:3,status:'ended'}]}
  const pub={...r,id:2,fork:true}
  const current=[{...r,slug:'renamed'},pub,{...r,id:3},{...r,id:4,private:true}]
  const one=monitorScope(current,known)
  assert.deepEqual(one.repos.map(t=>[t.id,t.observe]),[[1,true],[2,true]])
  assert.deepEqual(one.excluded,[3])
  const two=monitorScope([{...r,archived:true},{...pub,private:true}],known,one)
  assert.deepEqual(two.repos,[])
  assert.ok(two.excluded.includes(1))
  const three=monitorScope([r,pub],known,two)
  assert.deepEqual(three.repos,[])
  assert.deepEqual(monitorScope([r],{repos:[{...registry.repos[0],revision:2}]},three).repos.map(x=>x.id),[1])
  const lost=monitorScope([],registry,one)
  assert.ok(lost.issues.includes('missing:1'))
  assert.equal(monitorScope([r],registry,lost).repos.length,0)
})

test('App still attempts alerts with an obsolete disabled flag and isolates an empty repository',async()=>{
  const app={listOwned:async()=>[r,{...r,id:2,slug:'empty'},{...r,id:3,private:true,slug:'secret'}]}
  let alerts=0
  const api=async(route,...args)=>{
    if(route==='graphql'){
      assert.ok(!args.includes('name=secret'))
      const empty=args.includes('name=empty')
      return {data:{repository:{databaseId:empty?2:1,nameWithOwner:'AllegroMoltoV/'+(empty?'empty':'sample'),
        isArchived:false,isFork:false,isPrivate:false,isEmpty:empty,
        defaultBranchRef:empty?null:{name:'main',target:{oid:'a'}},y:{oid:'new'},
        deployments:{nodes:[]},pullRequests:{nodes:[],pageInfo:{hasNextPage:false}}}}}
    }
    if(route.includes('dependabot/alerts')) {alerts++;return [[]]}
    return {id:1,name:'AllegroMoltoV/sample'}
  }
  const args={registry,app,flags:{1:false},checks:{1:{configOid:'old:-'}},mode:'monitor',api,evidence:[]}
  const a=await scan(args)
  assert.equal(alerts,1)
  assert.equal(a.repos.length,1)
  assert.deepEqual(a.repos[0].alerts,[])
  assert.deepEqual(a.repos[0].errors,[])
  assert.ok(a.audit.includes('empty:2')&&a.audit.includes('config:1:new:-'))
  const b=await scan({...args,previous:a,api:async(...p)=>{
    if(p[0].includes('dependabot/alerts')) throw Object.assign(Error(),{stderr:'HTTP 403'})
    return api(...p)
  }})
  assert.equal(b.repos[0].alerts,null)
  assert.ok(b.repos[0].errors.includes('alerts:HTTP 403'))
  assert.deepEqual(b.repos[0].lastSuccess.alerts,a.repos[0].lastSuccess.alerts)
  assert.equal(b.repos[0].alertsEnabled,null)
  const c=await scan({...args,previous:a,api:async(...p)=>{
    if(p[0].includes('dependabot/alerts')) throw Object.assign(Error(),{
      stderr:'gh: Dependabot alerts are disabled for this repository. (HTTP 403)\n'})
    return api(...p)
  }})
  assert.equal(c.repos[0].alertsEnabled,false)
  assert.equal(c.repos[0].alerts,null)
  assert.deepEqual(c.repos[0].errors,[])
  assert.deepEqual(c.repos[0].lastSuccess.alerts,a.repos[0].lastSuccess.alerts)
  assert.ok(c.audit.includes('alerts:1'))
})

function sample(started,enabled) {
  return bundle(registry,[],{mode:'monitor',started,issues:[],excluded:[],repos:[
    {...r,errors:[],prs:[],alertsEnabled:enabled,configOid:'v1',alerts:enabled?[]:null}]})
}
test('interrupted sync retries only the exact patch, without dropping decisions or exposing approvals',t=>{
  const root=mkdtempSync(join(tmpdir(),'weekly-sync-'))
  t.after(()=>rmSync(root,{recursive:true}))
  const f=join(root,'input.json')
  const a=sample(initial,false),b=sample(later,true)
  writeFileSync(f,JSON.stringify(a))
  assert.equal(delta(a,sample(later,false)).records.length,0)
  const patch=JSON.parse(JSON.stringify(delta(a,b)))
  const hash=install(f,patch)
  assert.equal(hash,digest(apply(a,patch)))
  assert.equal(install(f,patch),hash)
  const saved=JSON.parse(readFileSync(f))
  assert.deepEqual(saved.registry.approved,[])
  assert.equal(saved.flags[1],true)
  assert.throws(()=>install(f,{...patch,synced:initial}))
  assert.throws(()=>delta(b,{...sample('2026-12-10T00:00:00Z',true),registry:{repos:[]}}))
  assert.deepEqual(JSON.parse(readFileSync(f)),saved)
})

test('later release or rollback invalidates old evidence even if a deployment succeeded',()=>{
  const repo={id:1,merged:[{number:1,sha:'a',bot:true,mergedAt:initial}]}
  const evidence=[{id:1,number:1,sha:'a',expected:['web'],targets:[{target:'web',checkedAt:initial,proof:'version',result:'verified'}]}]
  for(const deployment of [null,{recent:[{commitOid:'old',latestStatus:{createdAt:later,state:'SUCCESS'}}]},{release:{publishedAt:later}}])
    assert.equal(delivery({...repo,deployment},evidence)[0].status,'pending')
})
test('a preview alone cannot supersede a verified production deployment',()=>{
  const repo={id:1,merged:[{number:1,sha:'a',bot:true,mergedAt:initial}]}
  const evidence=[{id:1,number:1,sha:'a',expected:['web'],targets:[{target:'web',checkedAt:initial,proof:'version',result:'verified'}]}]
  const preview={environment:'Preview',createdAt:later,latestStatus:{createdAt:later,state:'SUCCESS'}}
  const production={environment:'Production',createdAt:initial,latestStatus:{createdAt:initial,state:'SUCCESS'}}
  const status=(recent,release)=>delivery({...repo,deployment:{recent,release}},evidence)[0].status
  assert.equal(status([preview,production]),'reviewed')
  assert.equal(status([preview,preview,preview]),'pending')
  assert.equal(status([preview,{...production,createdAt:later}]),'pending')
  assert.equal(status([preview,{...production,latestStatus:{createdAt:later,state:'FAILURE'}}]),'pending')
  assert.equal(status([preview,production],{publishedAt:later}),'pending')
  assert.equal(status([{...preview,environment:'Preview Production'},production]),'pending')
})
test('authentication failures across a weekly boundary preserve observations and queue one weekly report',async()=>{
  const config=sample(initial,true)
  const prior=await poll(config,null,initial,async()=>config.seed)
  const fail=async()=>{throw Error()}
  const state=await poll(config,prior,later,fail)
  const retry=await poll(config,state,later,fail)
  assert.equal(retry.notifications.queue.filter(x=>x.kind==='weekly').length,1)
  assert.equal(retry.success,initial)
  assert.equal(retry.snapshot.started,initial)
})

test('targeted audit does not apply missing, unrelated or retired observations',()=>{
  const base=sample(initial,false)
  const data={mode:'monitor',started:later,issues:['missing:2'],missing:[2],excluded:[],
    repos:[{...r,alertsEnabled:true,configOid:'new',errors:[],prs:[],alerts:[]}]}
  const next=prepare(base,registry,[],data,[1])
  assert.equal(apply(base,delta(base,next)).flags[1],true)
  assert.throws(()=>prepare(base,registry,[],data,[2]))
  assert.throws(()=>prepare(base,registry,[],{...data,repos:[]},[1]))
  const retired={repos:[{id:1,status:'ended'}]}
  assert.throws(()=>prepare(base,retired,[],data,[1]))
  const end=prepare(base,retired,[],{...data,repos:[],excluded:[1]},[1])
  assert.equal(apply(base,delta(base,end)).registry.repos[0].status,'ended')
})

test('retired IDs and optional fields survive a JSON round trip without creating updates',()=>{
  const a=sample(initial,false),b=sample(later,false)
  for(const x of [a,b]) x.registry.repos.push({id:2,status:'ended'})
  assert.equal(delta(JSON.parse(JSON.stringify(a)),b).records.length,0)
})
