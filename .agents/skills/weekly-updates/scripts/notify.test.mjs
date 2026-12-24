import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advance, message } from './notify.mjs'

const day = n => new Date(Date.UTC(2026,0,1+n,0)).toISOString()
const snap = (...repos) => ({mode:'monitor',repos,issues:[]})
const repo = (id,overrides={}) => ({id,alerts:[],prs:[],delivery:[],errors:[],...overrides})
const alert = (number,severity) => ({number,severity})
const pr = (number,result='SUCCESS') => ({number,checks:[{name:'check',result}]})
const item = number => ({number,status:'unknown'})
const step = (state,n,...repos) => advance(state,snap(...repos),day(n))

test('baseline suppresses known alerts, urgent notifications follow ID, number and severity',()=>{
  const initial=step(null,0,repo(1,{alerts:[alert(1,'critical'),alert(2,'high')]}),repo(2))
  assert.deepEqual(initial.queue,[])
  const sameTotal=step(initial,1,repo(1,{alerts:[alert(3,'high'),alert(2,'critical')]}),
    repo(2,{alerts:[alert(1,'critical')]}))
  assert.deepEqual(sameTotal.queue.map(x=>x.counts),[{critical:2,high:1}])
  assert.deepEqual(initial.queue,[])
  sameTotal.queue[0].status='uncertain'
  const lower=step(JSON.parse(JSON.stringify(sameTotal)),2,
    repo(1,{alerts:[alert(2,'high'),alert(3,'high')]}),repo(2,{alerts:[alert(1,'critical')]}))
  assert.deepEqual(lower.queue,sameTotal.queue)
  const raised=step(lower,3,repo(1,{alerts:[alert(2,'critical')]}),repo(2))
  assert.equal(raised.queue[1].counts.critical,1)
  assert.notEqual(raised.queue[0].id,raised.queue[1].id)
})

test('missing and partial observations retain successful comparisons without duplicate failures',()=>{
  const ok=repo(1,{alerts:[alert(1,'high')],prs:[pr(4)],delivery:[item(3)]})
  const partial=repo(1,{alerts:null,prs:null,delivery:null,errors:['inventory:HTTP 403']})
  const base=step(null,0,ok)
  const first=step(base,1,partial)
  const offline=advance(first,null,day(2))
  const repeated=advance(offline,null,day(3))
  const stillBroken=step(repeated,4,partial)
  assert.deepEqual(stillBroken.queue.map(x=>x.kind),['failure','failure'])
  const recovered=step(stillBroken,7,ok)
  assert.deepEqual(recovered.queue,stillBroken.queue)
  const again=step(recovered,8,partial)
  assert.equal(again.queue.length,3)
  const missing={...snap({id:1,errors:['missing']}),issues:['missing:1']}
  const lost=advance(again,missing,day(9))
  assert.equal(lost.queue.at(-1).counts.failures,1)
  const returned=step(lost,10,{...ok,alerts:[alert(1,'high'),alert(2,'high')]})
  assert.deepEqual(returned.queue.at(-1).counts,{critical:0,high:1})
})

test('preserves changes between weekly boundaries, excludes ended repos, rolls over on JST date',()=>{
  const base=step(null,0,repo(1),repo(2))
  const mid=step(base,1,repo(1,{prs:[pr(2)]}),repo(2,{prs:[pr(3)]}))
  const changed=step(mid,2,repo(1,{prs:[pr(2,'FAILURE')],delivery:[item(5)]}),repo(2))
  const completed=repo(1,{delivery:[{number:5,status:'reviewed'}]})
  const before=advance(changed,{...snap(completed),excluded:[2]},'2026-01-07T14:59:59Z')
  assert.equal(before.queue.length,0)
  const due=advance(before,snap(completed),'2026-01-07T15:00:00Z')
  assert.deepEqual(due.queue.map(x=>x.counts),[{prs:1,delivery:1}])
  assert.equal(due.queue[0].kind,'weekly')
  assert.equal(due.queue[0].status,'pending')
  assert.deepEqual(step(due,14,completed).queue,due.queue)
})

test('same PR number in two repositories and partial progress in multiple deployments',()=>{
  const first=repo(1,{prs:[pr(1)],delivery:[item(2)]})
  const second=repo(2,{prs:[pr(1)]})
  const base=step(null,0,first,second)
  const updated=step(base,1,{...first,prs:[pr(1,'FAILURE')],delivery:[
    {number:2,status:'pending',targets:[{target:'app',result:'verified'}]}]},repo(2))
  const result=advance(updated,null,day(7))
  assert.deepEqual(result.queue.map(x=>x.kind),['failure'])
  const retry=step(result,8,first,second)
  assert.deepEqual(retry.queue.at(-1).counts,{prs:2,delivery:1})
})

test('private metadata and diagnostics cannot enter messages or the outbox',()=>{
  const secret='SECRET@example.invalid'
  const current=repo(1,{slug:secret,alerts:[{...alert(1,'high'),path:secret}],
    errors:[secret],prs:[{number:1,checks:[{name:secret,result:secret}]}]})
  const state=step(step(null,0,repo(1)),7,current)
  assert.deepEqual(state.queue.map(x=>x.kind),['urgent','failure','weekly'])
  assert.equal(JSON.stringify(state).includes(secret),false)
  for (const event of state.queue) {
    const body=message({...event,id:secret,detail:secret})
    assert.equal(body.includes(secret),false)
    assert.match(body,/2026-01-08 09:00 JST/)
  }
  assert.throws(()=>message({...state.queue[0],counts:{critical:secret,high:0}}))
  assert.throws(()=>message({...state.queue[0],kind:secret}))
  assert.throws(()=>step(state,8,current,current))
})
