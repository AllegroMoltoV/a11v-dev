import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advance, message, paginate } from './notify.mjs'
import { flush } from './outbox.mjs'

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

test('invalid names, free text and diagnostics cannot enter messages or the outbox',()=>{
  const secret='SECRET@example.invalid'
  const current=repo(1,{slug:secret,alerts:[{...alert(1,'high'),path:secret}],
    errors:[secret],prs:[{number:1,checks:[{name:secret,result:secret}]}]})
  const state=advance(step(null,0,repo(1)),{...snap(current),audit:[secret]},day(7))
  assert.deepEqual(state.queue.map(x=>x.kind),['urgent','audit','failure','weekly'])
  assert.deepEqual(state.queue.at(-1).counts,{prs:1,delivery:0,acquired:0,missing:1,failures:1,pending:1})
  assert.equal(JSON.stringify(state).includes(secret),false)
  for (const event of state.queue) {
    const body=message({...event,id:secret,detail:secret})
    assert.doesNotMatch(JSON.stringify(event.pages??[]),/SECRET|example.invalid/)
    assert.equal(body.includes(secret),false)
    assert.match(body,/2026-01-08 09:00 JST/)
  }
  assert.throws(()=>message({...state.queue[0],counts:{critical:secret,high:0}}))
  assert.throws(()=>message({...state.queue[0],kind:secret}))
  assert.throws(()=>step(state,8,current,current))
})

test('initial, new and raised alerts link to the correct public and private feeds',()=>{
  const feed=(id,high)=>repo(id,{slug:'repo-'+id,private:id===2,
    alerts:Array.from({length:5+high},(_,i)=>alert(i+1,i<5?'critical':'high'))})
  const a=feed(1,71), b=feed(2,18)
  const initial=step(step(null,0),1,a,b)
  const [body]=initial.queue[0].pages
  assert.match(body,/Critical 10件、High 89件/)
  for (const [id,n] of [[1,71],[2,18]]) {
    assert.ok(body.includes('[repo-'+id+'](https://github.com/AllegroMoltoV/repo-'+id+'/security/dependabot)　初回取得　Critical 5件、High '+n+'件'))
  }
  b.alerts[5].severity='critical'
  b.alerts.push(alert(100,'high'))
  const next=step(initial,2,a,b)
  assert.match(next.queue[1].pages[0],/重大度上昇　Critical 1件、High 0件/)
  assert.match(next.queue[1].pages[0],/新規検知　Critical 0件、High 1件/)
  assert.deepEqual(step(next,3,a,b).queue,next.queue)
})

test('weekly report distinguishes current checks and counts a PR with two changes once',()=>{
  const mid=step(step(null,0,repo(1)),1,repo(1,{slug:'old',prs:[pr(5)]}))
  const due=step(mid,7,repo(1,{slug:'new',prs:[pr(1),pr(2,'FAILURE'),{number:3}],delivery:[item(5)]}))
  const body=due.queue[0].pages[0]
  assert.match(body,/変化したPR 4件.*未マージ 3件/)
  assert.match(body,/new\/pull\/5\).*PR変化・反映状況変化・一覧外・反映未確認/)
  assert.equal(body.match(/\/pull\/5\)/g).length,1)
  assert.match(body,/CI成功.*\n.*CI失敗.*\n.*CI未判定/)
  assert.doesNotMatch(body,/old/)
  const gap=advance(mid,null,day(7)).queue.at(-1).pages[0]
  assert.match(gap,/全件欠測/)
  assert.match(gap,/old\/pull\/5\).*PR欠測/)
})

test('annual reminder follows the scheduled JST week, not the delayed send date',()=>{
  const at=(state,time)=>advance(state,snap(),time)
  const prior=at(null,'2026-12-31T00:00Z')
  assert.doesNotMatch(at(prior,'2027-01-07T00:00Z').queue[0].pages[0],/年初/)
  const base=at(null,'2027-12-23T00:00Z')
  const delayed=at(base,'2027-12-31T15:00Z')
  assert.doesNotMatch(delayed.queue[0].pages[0],/年初/)
  assert.deepEqual(at(delayed,'2028-01-05T14:59:59Z'),delayed)
  const due=at(delayed,'2028-01-05T15:00Z')
  assert.equal(due.week,base.week+14)
  assert.match(due.queue[1].pages[0],/2028-01-06 00:00 JST/)
  assert.match(due.queue[1].pages[0],/📅 年初の定期点検　a11v lab、Easy Sync Editor、Pianistroのコピーライト表記を確認してください。\n期間中/)
  assert.deepEqual(due.queue[1].counts,delayed.queue[0].counts)
  assert.deepEqual(at(due,'2028-01-06T00:00Z'),due)
  assert.doesNotMatch(at(due,'2028-01-13T00:00Z').queue[2].pages[0],/年初/)
})

test('catch up once after a long outage, including an offline weekly report',()=>{
  const base=advance(null,snap(),'2027-12-25T00:00Z')
  const missed=advance(base,null,'2029-01-20T00:00Z')
  assert.deepEqual(missed.queue.map(x=>x.kind),['failure','weekly'])
  assert.match(missed.queue[1].pages[0],/全件欠測/)
  const recovered=advance(missed,snap(),'2029-01-27T00:00Z')
  assert.deepEqual(recovered.queue.map(x=>x.kind),['failure','weekly','recovery','weekly'])
  assert.deepEqual(recovered.queue.map(x=>x.pages?.join('').includes('年初')??false),[false,true,false,false])
})

test('split at entry boundaries, resume only the unconfirmed page after 429 and restart',async()=>{
  assert.equal(paginate('a',['x'.repeat(1998)])[0].length,2000)
  assert.equal(paginate('a',['x'.repeat(1000),'y'.repeat(998)]).length,2)
  const prs=Array.from({length:51},(_,i)=>pr(i+1))
  const prior=advance(null,snap(repo(1)),'2027-12-25T00:00Z')
  const s=advance(prior,snap(repo(1,{slug:'sample',prs})),'2027-12-31T15:00Z')
  const pages=s.queue[0].pages
  assert.ok(pages.length>1)
  assert.equal(new Set(pages.join('').match(/\/pull\/\d+/g)).size,51)
  const received=[]
  const hook='https://discord.com/api/webhooks/123/example-token'
  const send=async(url,{body})=>{
    const {content,embeds,flags,allowed_mentions}=JSON.parse(body)
    assert.equal(content,'**📊 Dependabot｜週次報告**')
    assert.equal(embeds.length,1)
    const [{description,color}]=embeds
    assert.equal(color,0x3498db)
    assert.ok(description.length<=2000)
    assert.equal(flags,undefined)
    assert.deepEqual(allowed_mentions.parse,[])
    assert.ok(description.includes('通知 #1 '+(received.length+1)+'/'+pages.length))
    received.push(description)
    return Response.json({id:'ok'})
  }
  await flush(s,hook,()=>{},async(...args)=>received.length?Response.json({retry_after:1},{status:429}):send(...args),()=>0)
  const restored=JSON.parse(JSON.stringify(s))
  assert.equal(restored.queue[0].sent,1)
  await flush(restored,hook,()=>{},send,()=>1000)
  assert.deepEqual(received,pages)
  assert.match(received[0],/年初の定期点検/)
  assert.equal(received.join('').match(/年初の定期点検/g).length,1)
  assert.deepEqual(restored.queue,[])
})


test('every event reaches Discord with its own heading and color, including recovery without stored pages',async()=>{
  const broken=advance(step(null,0,repo(1)),{
    ...snap(repo(1,{alerts:[alert(1,'high')],errors:['private error']})),audit:['config:1']
  },day(1))
  const state=step(broken,7,repo(1))
  const received=[]
  await flush(state,'https://discord.com/api/webhooks/123/example-token',()=>{},async(url,{body})=>{
    assert.doesNotMatch(body,/private error|config:1/)
    const {content,embeds,allowed_mentions,flags}=JSON.parse(body)
    assert.deepEqual(allowed_mentions.parse,[])
    assert.equal(flags,undefined)
    assert.match(embeds[0].description,/JST/)
    received.push([content,embeds[0].color])
    return Response.json({id:'ok'})
  })
  assert.deepEqual(received,[
    ['**🚨 Dependabot｜緊急通知**',0xed4245],
    ['**⚙️ Dependabot｜設定変更の検知**',0x9b59b6],
    ['**⚠️ Dependabot｜巡回失敗**',0xf58220],
    ['**✅ Dependabot｜巡回復旧**',0x2ecc71],
    ['**📊 Dependabot｜週次報告**',0x3498db],
  ])
  assert.deepEqual(state.queue,[])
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

test('audit delivery groups only fresh reasons and names held repositories without leaking raw fields',async()=>{
  const input={...snap(repo(1,{slug:'example-one',alertsEnabled:false}),
    repo(2,{slug:'example-two',alertsEnabled:null})),
    scope:[{id:3,slug:'example-held'},{id:4,slug:'@everyone'}],
    audit:['config:1:old','new:1','alerts:1','new:1','alerts:2','review:3','empty:4']}
  const base=advance(null,{...input,audit:['config:1:old']},day(0))
  const state=advance(base,input,day(1))
  const sent=[]
  await flush(state,'https://discord.com/api/webhooks/123/example-token',()=>{},async(url,{body})=>{
    sent.push(JSON.parse(body).embeds[0].description)
    return Response.json({id:'ok'})
  })
  assert.equal(sent.length,1)
  assert.match(sent[0],/新規 5件/)
  assert.match(sent[0],/\[example-one\].*台帳未登録.*Alerts が無効/)
  assert.match(sent[0],/\[example-two\].*取得できません/)
  assert.match(sent[0],/\[example-held\].*再確認/)
  assert.match(sent[0],/ID 4.*初回コミット/)
  assert.doesNotMatch(sent[0],/@everyone|設定ファイル|config:1/)
  assert.deepEqual(advance(state,input,day(2)).queue,[])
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
