import test from 'node:test'
import assert from 'node:assert/strict'
import {auditRoutes} from './routes.mjs'
import {delivery} from './delivery.mjs'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const owner={id:1,slug:'example',status:'active'}
const owners={repos:[owner]}
const route={...owner,targets:['app','worker']}
const merged={number:2,sha:'abc',branch:'main',mergedAt:'2026-01-01',bot:false}
const repo={...owner,branch:'main',merged:[merged]}
const evidence={id:1,number:2,sha:'abc',manual:true,expected:['app','worker'],
  targets:route.targets.map(target=>({target,result:'verified',proof:'example',checkedAt:'2026-01-02'}))}
const audit=(row=evidence,entries=[route])=>auditRoutes(owners,{repos:entries},[row],{repos:[repo]})

test('A missing destination cannot disappear from both lists',()=>{
  const partial={...evidence,expected:['app'],targets:evidence.targets.slice(0,1)}
  assert.equal(delivery(repo,[partial])[0].status,'reviewed')
  assert.deepEqual(audit(partial),[1])
  assert.deepEqual(audit(),[])
  assert.deepEqual(audit(evidence,[]),[1])
  assert.deepEqual(audit(evidence,[route,route]),[1])
})

test('A replaced manual PR cannot stand in for the actual merge',()=>{
  assert.deepEqual(audit({...evidence,number:3}),[1])
  assert.deepEqual(audit({...evidence,sha:'def'}),[1])
  assert.deepEqual(audit({...evidence,manual:false}),[1])
  assert.deepEqual(audit({...evidence,targets:evidence.targets.slice(1)}),[1])
})

test('Past destinations only apply to their specific merge',()=>{
  const prior=[{number:2,sha:'abc',targets:route.targets}]
  const current={...route,targets:['app','worker','site'],prior}
  assert.deepEqual(audit(evidence,[current]),[])
  assert.deepEqual(audit(evidence,[{...current,prior:[{...prior[0],sha:'def'}]}]),[1])
})

test('An unrelated hold does not block selected IDs',()=>{
  const scope={repos:[owner,{id:3,status:'active',slug:'example-2'}]}
  const args=[scope,{repos:[route]},[evidence],{repos:[repo]}]
  assert.deepEqual(auditRoutes(...args),[3])
  assert.deepEqual(auditRoutes(...args,[1]),[])
})

test('PC export and staging refuse incomplete destinations before writing a patch',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'weekly-routes-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  mkdirSync(join(cwd,'.reports'))
  const write=(name,value)=>writeFileSync(join(cwd,name),JSON.stringify(value))
  const run=(...args)=>spawnSync(process.execPath,[fileURLToPath(new URL('./daily.mjs',import.meta.url)),...args],
    {cwd,encoding:'utf8',env:{SystemRoot:process.env.SystemRoot}})
  const active={...owner,private:false,archived:false,fork:false}
  const snapshot={mode:'monitor',started:'2026-01-03T00:00:00Z',issues:[],excluded:[],
    repos:[{...repo,...active,errors:[],alertsEnabled:true,alerts:[],prs:[],delivery:[]}]}
  write('.reports/weekly-owners.json',{repos:[active]})
  write('.reports/weekly-routes.json',{repos:[{...route,source:'local-only'}]})
  write('.reports/weekly-delivery.json',[evidence])
  write('current',snapshot)
  const result=run('--export','current')
  assert.equal(result.status,0,result.stderr)
  assert.doesNotMatch(result.stdout,/local-only/)
  write('base',JSON.parse(result.stdout))
  write('current',{...snapshot,started:'2026-01-04T00:00:00Z'})
  assert.equal(run('--stage','base','current','1').status,0)
  write('.reports/weekly-delivery.json',[{...evidence,expected:['app'],targets:evidence.targets.slice(0,1)}])
  for(const args of [['--export','current'],['--stage','base','current','1']]){
    const failure=run(...args)
    assert.equal(failure.status,1)
    assert.match(failure.stderr,/require review for IDs: 1/)
  }
  assert.equal(existsSync(join(cwd,'base.pending')),false)
})
