import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inventory, decide, openAlerts, record } from './scan.mjs'
import { guarded } from './guard.mjs'

test('inventory does not expand approval on rename, transfer, retirement or new IDs',()=>{
  const one={id:1,slug:'example-app',private:false,archived:false,fork:false}
  const registry={repos:[{...one,status:'active'}],approved:[1]}
  const scan=(repo,reg=registry)=>inventory([repo],reg)
  assert.equal(scan(one).repos[0].observe,false)
  for(const change of [{id:2},{private:true},{archived:true},{fork:true},{slug:'new-name'}])
    assert.equal(scan({...one,...change}).repos[0].observe,true)
  assert.deepEqual(scan({...one,id:2}).missing,[1])
  assert.equal(scan(one,{...registry,approved:[]}).repos[0].observe,true)
  assert.equal(scan(one,{...registry,repos:[{...one,status:'observe'}]}).repos[0].observe,true)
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
