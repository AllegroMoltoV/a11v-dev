import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundle,poll,summary } from './daily.mjs'
import { flush } from './outbox.mjs'

const now='2026-12-24T00:00:00Z'
const next='2026-12-25T00:00:00Z'
const owner={id:1,slug:'sample',private:true,fork:false,archived:false,status:'active'}
const owners={repos:[owner,{id:2,status:'ended',slug:'retired-name'}],approved:[1]}
const repo={...owner,errors:[],alertsEnabled:true,alerts:[],prs:[],delivery:[]}
const seed={mode:'monitor',started:now,issues:[],excluded:[2],repos:[repo]}
const evidence=[{id:1,number:1,sha:'a',expected:['web'],targets:[
  {target:'web',result:'verified',proof:'private-note',checkedAt:now}]}]
const config=bundle(owners,evidence,seed)
const hook='https://discord.com/api/webhooks/123/example-token'
const item=()=>({id:'1',kind:'urgent',counts:{critical:1,high:0},createdAt:now,status:'pending'})

test('export refuses unverified scope and strips PC permissions, retired names and free text',()=>{
  assert.deepEqual(config.registry.approved,[])
  assert.doesNotMatch(JSON.stringify(config),/retired-name|private-note/)
  assert.throws(()=>bundle(owners,[],{...seed,repos:[]}))
  assert.throws(()=>bundle(owners,[],{...seed,issues:['changed:1']}))
})

test('failed polling preserves the last successful snapshot and sends one failure event',async()=>{
  const good=await poll(config,null,next,async()=>structuredClone(seed))
  const fail=async()=>{throw Error('authentication failure')}
  const bad=await poll(config,good,'2026-12-26T00:00:00Z',fail)
  const again=await poll(config,bad,'2026-12-27T00:00:00Z',fail)
  assert.equal(again.success,next)
  assert.equal(again.notifications.queue.length,1)
  assert.equal(again.snapshot.started,now)
  assert.equal(summary(again).unsent[0].kind,'failure')
})

test('an old seed keeps the heartbeat without an annual reminder on initialization',async()=>{
  const collect=async()=>seed
  const first=await poll(config,null,'2028-01-06T00:00Z',collect)
  assert.deepEqual(first.notifications.queue.map(x=>x.kind),['weekly'])
  assert.doesNotMatch(first.notifications.queue[0].pages[0],/年初/)
  const running=await poll(config,null,'2027-12-30T00:00Z',collect)
  const due=await poll(config,running,'2028-01-06T00:00Z',collect)
  assert.match(due.notifications.queue.at(-1).pages[0],/年初の定期点検/)
})

test('elapsed time alone cannot invalidate delivery evidence',async()=>{
  let input
  const late=await poll(config,null,'2026-12-31T00:00:00Z',async x=>{
    input=x
    return structuredClone(seed)
  })
  assert.deepEqual(input.evidence,config.evidence)
  assert.equal(late.success,late.attempt)
  assert.deepEqual(late.snapshot.issues,[])
})

test('reserve before sending, confirm Discord receipt, omit message contents from status',async()=>{
  const s={queue:[item()]}
  let saved
  await flush(s,hook,()=>{saved=structuredClone(s)},async(url,options)=>{
    assert.equal(saved.queue[0].status,'sending')
    assert.equal(url,hook+'?wait=true')
    assert.equal(options.redirect,'error')
    assert.deepEqual(JSON.parse(options.body).allowed_mentions.parse,[])
    return Response.json({id:'123'})
  })
  assert.equal(saved.queue.length,0)
})

test('no replay after crash or ambiguous response, no redirect or token disclosure',async()=>{
  for(const send of [async()=>{throw Error(hook)},async()=>new Response('',{status:500})]){
    const s={queue:[item(),{...item(),id:'2',status:'sending'}]}
    await flush(s,hook,()=>{},send)
    let calls=0
    await flush(s,hook,()=>{},async()=>{calls++})
    assert.equal(calls,0)
    assert.equal(s.queue.every(x=>x.status==='uncertain'),true)
    assert.equal(JSON.stringify(s).includes(hook),false)
  }
  await assert.rejects(flush({queue:[item()]},'https://example.com/api/webhooks/123/token',()=>{}))
})

test('rate limiting delays pending message without changing its id',async()=>{
  const s={queue:[item()]}
  let calls=0
  const send=async()=>++calls===1?Response.json({retry_after:5},{status:429}):Response.json({id:'ok'})
  for (const time of [0,4999]) await flush(s,hook,()=>{},send,()=>time)
  assert.equal(calls,1)
  assert.equal(s.queue[0].id,'1')
  await flush(s,hook,()=>{},send,()=>5000)
  assert.equal(s.queue.length,0)
})

test('a newer PC sync does not hide an urgent change since the migration baseline',async()=>{
  const current={...seed,started:next,repos:[{...repo,alerts:[{number:1,severity:'high'}]}]}
  const input=bundle(owners,evidence,current,seed)
  const first=await poll(input,null,next,async()=>current)
  const repeated=await poll(input,first,next,async()=>current)
  assert.deepEqual(repeated.notifications.queue.map(x=>x.counts),[{critical:0,high:1}])
  assert.equal(repeated.source,next)
  await assert.rejects(poll(config,repeated,next,async()=>current))
})

test('disabled webhook keeps pending events and does not send',async()=>{
  const state={queue:[item()]}
  let calls=0
  await flush(state,null,()=>{},async()=>{calls++})
  assert.equal(calls,0)
  assert.equal(state.queue[0].status,'pending')
})
