import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { createApp } from './app.mjs'

const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048})
const owner = 'example-user'
const config = {clientId:'Iv1.example',installationId:'99',owner,
  privateKey:privateKey.export({type:'pkcs8',format:'pem'})}
const account = {login:owner,id:5}
const permissions = {metadata:'read',vulnerability_alerts:'read',pull_requests:'read'}
const install = {id:99,account,target_type:'User',target_id:5,repository_selection:'all',
  suspended_at:null,permissions}
const repo = id=>({owner:account,name:'sample-'+id,full_name:owner+'/sample-'+id,
  id,private:id===1,fork:id===2,archived:id===3,default_branch:'main'})

function fixture({installation={},session={},page,deny}={}) {
  let time = Date.parse('2026-01-01T00:00:00Z'), count = 0
  const requests = []
  const request = async (url,options)=>{
    const {pathname,searchParams} = new URL(url)
    requests.push({url,options})
    if (deny && pathname===deny.path)
      return Response.json({message:'not logged'},{status:deny.status})
    if (pathname==='/app/installations/99') return Response.json({...install,...installation})
    if (pathname==='/app/installations/99/access_tokens') return Response.json({
      token:'temporary-'+(++count),expires_at:new Date(time+3600000).toISOString(),
      permissions,repository_selection:'all',...session
    },{status:201})
    if (pathname==='/installation/repositories')
      return Response.json(page(Number(searchParams.get('page'))))
    throw Error('unknown path')
  }
  return {app:createApp(config,{request,now:()=>time}),requests,advance:ms=>{time+=ms}}
}

test('issues one scoped installation token for concurrent requests and renews before expiry',async()=>{
  const {app,requests,advance} = fixture()
  assert.deepEqual(await Promise.all([app.token(),app.token()]),['temporary-1','temporary-1'])
  assert.equal(requests.length,2)
  const {options} = requests[1]
  assert.equal(options.redirect,'error')
  assert.equal(options.method,'POST')
  assert.deepEqual(JSON.parse(options.body),{permissions})
  const [head,body,signature] = options.headers.Authorization.slice(7).split('.')
  assert.ok(verify('RSA-SHA256',Buffer.from(head+'.'+body),publicKey,Buffer.from(signature,'base64url')))
  const decoded = JSON.parse(Buffer.from(body,'base64url'))
  assert.equal(decoded.iss,config.clientId)
  assert.equal(decoded.exp-decoded.iat,600)
  advance(58*60000)
  assert.equal(await app.token(),'temporary-1')
  advance(60000)
  assert.equal(await app.token(),'temporary-2')
})

test('all pages use the installation token, including a private repository and a fork',async()=>{
  const {app,requests} = fixture({page:n=>({total_count:101,repositories:n===1?
    Array.from({length:100},(_,i)=>repo(i+1)):[repo(101)]})})
  const repos = await app.listOwned()
  assert.equal(repos.length,101)
  assert.equal(repos[0].private,true)
  assert.equal(repos[1].fork,true)
  assert.equal(repos.at(-1).slug,'sample-101')
  assert.deepEqual(requests.slice(2).map(x=>x.options.headers.Authorization),['Bearer temporary-1','Bearer temporary-1'])
})

test('rejects unrelated or suspended installations and elevated scopes before issuing a token',async()=>{
  for (const installation of [{id:100},{target_id:6},{account:{...account,login:'other'}},
    {repository_selection:'selected'},{suspended_at:'2026-01-01'},
    {permissions:{...permissions,administration:'read'}},{permissions:{...permissions,contents:'write'}}]) {
    const {app,requests} = fixture({installation})
    await assert.rejects(app.listOwned(),/Unexpected GitHub App/)
    assert.equal(requests.length,1)
  }
})

test('rejects malformed, expired, or unexpectedly restricted token responses before listing',async()=>{
  for (const session of [{token:''},{expires_at:'2025-01-01'},{repository_selection:'selected'},
    {permissions:{...permissions,pull_requests:'write'}}]) {
    const {app,requests} = fixture({session})
    await assert.rejects(app.listOwned(),/Unexpected/)
    assert.equal(requests.length,2)
  }
})

test('missing rows, changed counts, duplicate IDs and owner drift cannot yield a partial inventory',async()=>{
  const first = Array.from({length:100},(_,i)=>repo(i+1))
  for (const last of [{total_count:101,repositories:[]},{total_count:102,repositories:[repo(101),repo(102)]},
    {total_count:101,repositories:[repo(1)]},{total_count:101,repositories:[{...repo(101),owner:{...account,id:6}}]}]) {
    const {app} = fixture({page:n=>n===1?{total_count:101,repositories:first}:last})
    await assert.rejects(app.listOwned(),/Incomplete|Unexpected/)
  }
})

test('authentication, access, and rate failures are not treated as no repositories',async()=>{
  for (const [path,status] of [['/app/installations/99',401],['/app/installations/99/access_tokens',403],
    ['/installation/repositories',404],['/installation/repositories',429]]) {
    const {app} = fixture({deny:{path,status}})
    await assert.rejects(app.listOwned(),{message:'GitHub App HTTP '+status})
  }
})
