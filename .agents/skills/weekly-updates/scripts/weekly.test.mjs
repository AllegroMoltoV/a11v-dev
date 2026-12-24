import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inventory, decide, openAlerts, record } from './scan.mjs'
import { history, delivery } from './delivery.mjs'
import { guarded } from './guard.mjs'

test('inventory does not expand approval on rename, transfer, retirement or new IDs',()=>{
  const one={id:1,slug:'example-app',private:false,archived:false,fork:false}
  const registry={repos:[{...one,status:'active'}],approved:[1]}
  const scan=(repo,reg=registry)=>inventory([repo],reg)
  assert.equal(scan(one).repos[0].observe,false)
  for(const change of [{id:2},{private:true},{archived:true},{fork:true},{slug:'new-name'}])
    assert.equal(scan({...one,...change}).repos.length,0)
  assert.deepEqual(scan({...one,id:2}).missing,[1])
  assert.equal(scan(one,{...registry,approved:[]}).repos[0].observe,true)
  const ended=scan(one,{...registry,repos:[{...one,status:'ended'}]})
  assert.deepEqual(ended.excluded,[1])
  assert.deepEqual(ended.repos,[])
  const fork={...one,fork:true}
  assert.equal(scan(fork,{...registry,repos:[{...fork,status:'active'}]}).repos[0].observe,true)
  assert.equal(scan(one,{...registry,repos:[{...one,status:'observe'}]}).repos.length,0)
  assert.throws(()=>inventory([one,one],registry))
})

test('all alert pages, partial failure, recovery with unchanged total',async()=>{
  const alert=number=>({number,state:'open',security_advisory:{ghsa_id:'sample',severity:'high'},
    dependency:{package:{name:'sample'},manifest_path:'package.json'},security_vulnerability:{}})
  const results=await openAlerts('example',1,async()=>[[alert(1)],[alert(2)]])
  assert.equal(results.length,2)
  await assert.rejects(openAlerts('example',1,async()=>[[alert(1)],[alert(1)]]))
  await assert.rejects(openAlerts('example',1,async()=>{throw Error('HTTP 403')}))
  const first={id:1},partial={id:1},next={id:1}
  record(first,null,'alerts',results,'t1')
  record(partial,first,'alerts',null,'t2')
  record(partial,first,'prs',[{number:1}],'t2')
  assert.equal(partial.alertDelta,null)
  assert.equal(partial.lastSuccess.alerts.time,'t1')
  assert.equal(partial.lastSuccess.prs.time,'t2')
  record(next,partial,'alerts',[{number:2},{number:3}],'t3')
  assert.deepEqual(next.alertDelta,{opened:[3],noLongerOpen:[1]})
  assert.throws(()=>record({id:2},first,'alerts',[],'t3'))
})

test('incomplete or mixed CI cannot authorize updates',()=>{
  const repo={branch:'main',sha:'m',required:['build'],errors:[]}
  const pr={baseRefName:'main',baseRefOid:'m',mergeable:'MERGEABLE',checks:[{name:'build',result:'SUCCESS'}]}
  assert.equal(decide(repo,pr).decision,'manual-review')
  for(const result of ['SKIPPED','CANCELLED','FAILURE','IN_PROGRESS','NEUTRAL']) {
    const v = decide(repo,{...pr,checks:[...pr.checks,{name:'extra',result}]})
    assert.equal(v.decision,'hold')
    assert.deepEqual(v.reasons,['extra:'+result])
  }
  assert.deepEqual(decide(repo,{...pr,checks:[]}).reasons,['no-ci','required:build'])
  assert.deepEqual(decide(repo,{...pr,checks:[{name:'build',result:'FAILURE'}]}).reasons,['build:FAILURE'])
  assert.equal(decide({...repo,errors:['403']},pr).decision,'hold')
  assert.equal(decide({...repo,observe:true},pr).decision,'hold')
})

test('two processes can create only one simulated PR', async()=>{
  const dir=mkdtempSync(join(tmpdir(),'weekly-'))
  const url=new URL('guard.mjs',import.meta.url).href
  const child = 'import {guarded} from '+JSON.stringify(url)+';import {appendFileSync} from "node:fs";'+
    'try{guarded(process.argv[1],123,"pr",()=>{appendFileSync(process.argv[1]+"/calls","x");return "accepted"})}'+
    'catch(e){if(e.code!=="EEXIST")throw e}'
  function start() {
    return new Promise((ok,fail)=>{
      const cp=spawn(process.execPath,['--input-type=module','-e',child,dir],{windowsHide:true,stdio:'inherit'})
      cp.on('error',fail)
      cp.on('exit',n=>n===0?ok():fail(Error(String(n))))
    })
  }
  await Promise.all([start(),start()])
  assert.equal(readFileSync(join(dir,'calls'),'utf8'),'x')
  assert.equal(guarded(dir,123,'pr',()=>assert.fail()),'already-recorded')
})

test('unknown remote outcome blocks another submission',()=>{
  const dir=mkdtempSync(join(tmpdir(),'weekly-'))
  const send=()=>guarded(dir,456,'pr',()=>{
    appendFileSync(join(dir,'calls'),'x')
    throw Error('interrupted')
  })
  assert.throws(send,/interrupted/)
  assert.throws(send,{code:'EEXIST'})
  assert.equal(readFileSync(join(dir,'calls'),'utf8'),'x')
})

test('merge checkpoint overlaps equal timestamps and survives a failed second page',async()=>{
  const repo={id:1,slug:'example',sha:'a',branch:'main',private:false,archived:false,fork:false}
  const start='2026-01-01T00:00:00Z'
  const page=(number,hasNextPage)=>({data:{repository:{
    databaseId:1,nameWithOwner:'AllegroMoltoV/example',isPrivate:false,isArchived:false,isFork:false,
    defaultBranchRef:{name:'main',target:{oid:'a'}},
    pullRequests:{nodes:[{number,author:{login:'dependabot'},mergeCommit:{oid:'sha'+number},
      mergedAt:start,updatedAt:start,baseRefName:'main'}],pageInfo:{endCursor:'next',hasNextPage}}
  }}})
  const previous={id:1}
  record(previous,null,'merged',[{number:1,mergedAt:start}],start)
  const response=(...args)=>args.includes('after=next')?page(2,false):page(3,true)
  const rows=await history(repo,previous,response,start)
  assert.deepEqual(rows.map(x=>x.number).sort(),[1,2,3])
  await assert.rejects(history(repo,previous,(...args)=>{
    if(args.includes('after=next'))throw Error('HTTP 403')
    return page(3,true)
  },start))
  record(repo,previous,'merged',null,'2026-01-02T00:00:00Z')
  assert.equal(repo.lastSuccess.merged.time,start)
  assert.equal(delivery(repo,[]),null)
})

test('a merge is not delivered without evidence for each target at the correct revision',()=>{
  const time='2025-01-01T00:00:00Z'
  const repo={id:1,merged:[{number:2,sha:'a',bot:true,mergedAt:time}]}
  const t={target:'app',result:'verified',proof:'version-1',checkedAt:time}
  const row={id:1,number:2,sha:'a',expected:['app','service'],targets:[t,{...t,target:'service'}]}
  const status=x=>delivery(repo,[x])[0].status
  assert.equal(status(row),'reviewed')
  assert.equal(status({...row,sha:'b'}),'unknown')
  assert.equal(status({...row,id:2}),'unknown')
  assert.equal(status({...row,targets:[t,t]}),'unknown')
  assert.equal(status({...row,targets:[t,{...t,target:'service',result:'pending'}]}),'pending')
  assert.equal(status({...row,targets:[t]}),'pending')
  assert.equal(status({...row,expected:['app'],targets:[{...t,proof:''}]}),'pending')
})

test('explicit manual merge predating the checkpoint is verified against repository history',async()=>{
  const repo={id:1,slug:'example',sha:'a',branch:'main',private:true,archived:false,fork:false}
  const time='2025-01-01T00:00:00Z'
  const previous={id:1}
  record(previous,null,'merged',[],'2025-01-02T00:00:00Z')
  const page=(...args)=>{
    const last=args.includes('after=next')
    return {data:{repository:{databaseId:1,nameWithOwner:'AllegroMoltoV/example',isPrivate:true,
      isArchived:false,isFork:false,defaultBranchRef:{name:'main',target:{oid:'a'}},
      pullRequests:{nodes:[{number:last?2:3,author:{login:'test'},mergeCommit:{oid:'abc'},
        mergedAt:time,updatedAt:time,baseRefName:'main'}],pageInfo:{endCursor:'next',hasNextPage:!last}}}}}
  }
  const evidence=[{id:1,number:2,manual:true,sha:'wrong',expected:['app'],
    targets:[{target:'app',proof:'version',checkedAt:time,result:'verified'}]}]
  repo.merged=await history(repo,previous,page,'2025-01-03T00:00:00Z',evidence)
  assert.deepEqual(repo.merged.map(x=>x.number),[2])
  assert.equal(delivery(repo,evidence)[0].status,'unknown')
  evidence[0].sha='abc'
  assert.equal(delivery(repo,evidence)[0].status,'reviewed')
  await assert.rejects(history({...repo,private:false},previous,page,'2025-01-03T00:00:00Z',evidence))
})
