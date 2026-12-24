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
  assert.deepEqual(recovered.queue.map(x=>x.kind),['failure','failure','recovery','weekly'])
  assert.deepEqual(recovered.queue.at(-1).counts,{prs:0,delivery:0,acquired:1,missing:0,failures:0,pending:0})
  const again=step(recovered,8,partial)
  assert.deepEqual(again.queue.slice(-2).map(x=>x.kind),['weekly','failure'])
  const missing={...snap({id:1,errors:['missing']}),issues:['missing:1']}
  const lost=advance(again,missing,day(9))
  assert.equal(lost.queue.at(-1).counts.failures,1)
  const returned=step(lost,10,{...ok,alerts:[alert(1,'high'),alert(2,'high')]})
  assert.deepEqual(returned.queue.at(-2).counts,{critical:0,high:1})
  assert.equal(returned.queue.at(-1).kind,'recovery')
})

test('preserves changes between weekly boundaries, excludes ended repos, rolls over on JST date',()=>{
  const base=step(null,0,repo(1),repo(2))
  const mid=step(base,1,repo(1,{prs:[pr(2)]}),repo(2,{prs:[pr(3)]}))
  const changed=step(mid,2,repo(1,{prs:[pr(2,'FAILURE')],delivery:[item(5)]}),repo(2))
  const completed=repo(1,{delivery:[{number:5,status:'reviewed'}]})
  const before=advance(changed,{...snap(completed),excluded:[2]},'2026-01-07T14:59:59Z')
  assert.equal(before.queue.length,0)
  const due=advance(before,snap(completed),'2026-01-07T15:00:00Z')
  assert.deepEqual(due.queue.map(x=>x.counts),[{prs:1,delivery:1,acquired:1,missing:0,failures:0,pending:0}])
  assert.equal(due.queue[0].kind,'weekly')
  assert.equal(due.queue[0].status,'pending')
  assert.deepEqual(step(due,7,completed).queue,due.queue)
  const nextWeek=step(due,14,completed)
  assert.deepEqual(nextWeek.queue.map(x=>x.kind),['weekly','weekly'])
  assert.deepEqual(nextWeek.queue.at(-1).counts,{prs:0,delivery:0,acquired:1,missing:0,failures:0,pending:0})
})

test('same PR number in two repositories and partial progress in multiple deployments',()=>{
  const first=repo(1,{prs:[pr(1)],delivery:[item(2)]})
  const second=repo(2,{prs:[pr(1)]})
  const base=step(null,0,first,second)
  const updated=step(base,1,{...first,prs:[pr(1,'FAILURE')],delivery:[
    {number:2,status:'pending',targets:[{target:'app',result:'verified'}]}]},repo(2))
  const result=advance(updated,null,day(7))
  assert.deepEqual(result.queue.map(x=>x.kind),['failure','weekly'])
  assert.deepEqual(result.queue.at(-1).counts,{prs:2,delivery:1,offline:1})
  const retry=step(result,8,first,second)
  assert.deepEqual(retry.queue.map(x=>x.kind),['failure','weekly','recovery'])
})

test('private metadata and diagnostics cannot enter messages or the outbox',()=>{
  const secret='SECRET@example.invalid'
  const current=repo(1,{slug:secret,alerts:[{...alert(1,'high'),path:secret}],
    errors:[secret],prs:[{number:1,checks:[{name:secret,result:secret}]}]})
  const state=advance(step(null,0,repo(1)),{...snap(current),audit:[secret]},day(7))
  assert.deepEqual(state.queue.map(x=>x.kind),['urgent','audit','failure','weekly'])
  assert.deepEqual(state.queue.at(-1).counts,{prs:1,delivery:0,acquired:0,missing:1,failures:1,pending:1})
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


test('new and newly enabled feeds report initial urgent alerts once, retaining history on errors',()=>{
  const disabled=repo(1,{alerts:null,alertsEnabled:false})
  const base=step(null,0,disabled)
  const enabled=repo(1,{alertsEnabled:true,alerts:[alert(1,'high'),alert(2,'low')]})
  const added=repo(2,{alerts:[alert(1,'critical')]})
  const first=step(base,1,enabled,added)
  assert.deepEqual(first.queue.map(x=>x.counts),[{critical:1,high:1}])
  const gap=step(first,2,repo(1,{alerts:null,errors:['HTTP 403']}),added)
  const again=step(gap,3,enabled,added)
  assert.deepEqual(again.queue.map(x=>x.kind),['urgent','failure','recovery'])
})

test('new audit items are counted once across restarts, outage, clearance and recurrence',()=>{
  const observed=(...audit)=>({...snap(repo(1)),audit})
  const base=advance(null,observed('known:1'),day(0))
  const first=advance(base,observed('known:1','new:2','new:2','config:1'),day(1))
  const stopped=advance(first,null,day(2))
  const restored=advance(JSON.parse(JSON.stringify(stopped)),observed('new:2','config:1'),day(3))
  const changed=advance(restored,observed('config:2'),day(4))
  const recurring=advance(changed,observed('new:2','config:2'),day(5))
  assert.deepEqual(recurring.queue.map(x=>x.kind),['audit','failure','recovery','audit','audit'])
  assert.deepEqual(recurring.queue.filter(x=>x.kind==='audit').map(x=>x.counts.pending),[2,1,1])
})

test('full outage across weekly boundaries reports unknown coverage and one recovery',()=>{
  let state=step(null,0,repo(1))
  for (const n of [6,7,7,8,14,14]) state=advance(state,null,day(n))
  assert.deepEqual(state.queue.map(x=>x.kind),['failure','weekly','weekly'])
  assert.deepEqual(state.queue.at(-1).counts,{offline:1,prs:0,delivery:0})
  const recovered=step(step(state,14,repo(1)),14,repo(1))
  assert.deepEqual(recovered.queue.map(x=>x.kind),['failure','weekly','weekly','recovery'])
})

test('queued weekly reports from the old collector remain deliverable after migration',()=>{
  const old=step(null,0,repo(1))
  const legacy={kind:'weekly',id:'1',status:'pending',counts:{prs:4,delivery:3},createdAt:day(0)}
  old.queue=[legacy]
  old.sequence=1
  const next=step(old,7,repo(1))
  assert.deepEqual(next.queue[0],legacy)
  assert.equal(next.queue[1].id,'2')
  assert.equal(message(next.queue[0]),'2026-01-01 09:00 JST\n今週の変化　更新PR 4件、反映待ちの変化 3件')
})

test('missing IDs without a row count as a gap, not as resolution of pending audits',()=>{
  const audited={...snap(repo(1),repo(2)),audit:['config:2']}
  const first=advance(step(null,0,repo(1),repo(2)),audited,day(1))
  const gap=advance(first,{...snap(repo(1)),missing:[2],issues:['missing:2']},day(7))
  assert.deepEqual(gap.queue.at(-1).counts,{prs:0,delivery:0,acquired:1,missing:1,failures:1,pending:0})
  const returned=advance(gap,audited,day(8))
  assert.deepEqual(returned.queue.map(x=>x.kind),['audit','failure','weekly','recovery'])
})
