import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { eligible } from './scan.mjs'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// Leave a durable lock on uncertain outcomes. Never reclaim one based on age.
export function guarded(dir, id, key, action) {
  if (!Number.isSafeInteger(id) || id <= 0 || !/^[a-z0-9-]{1,150}$/.test(key)) throw Error('invalid operation')
  mkdirSync(dir, { recursive:true, mode:0o700 })
  const lock = join(dir, id+'.lock')
  const done = join(dir, id+'-'+key+'.done')
  const meta = { id, key, pid:process.pid, started:new Date().toISOString() }
  writeFileSync(lock, JSON.stringify(meta), { flag:'wx', mode:0o600 })
  if (existsSync(done)) {
    unlinkSync(lock)
    return 'already-recorded'
  }
  const result = action()
  if (result === 'unchanged') {
    unlinkSync(lock)
    return result
  }
  if (result !== 'accepted') throw Error('uncertain result')
  renameSync(lock,done)
  return result
}

function api(...args) {
  return JSON.parse(execFileSync('gh',['api','--hostname','github.com', ...args],
    { encoding:'utf8', timeout:45000, windowsHide:true }))
}

// Only the exact, separately approved head and base pair may be refreshed.
export function refresh(slug, number, head, base, id) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(slug) ||
      !Number.isSafeInteger(number) || number < 1 || ![head,base].every(s=>/^[a-f0-9]{40}$/.test(s)))
    throw Error('invalid target')
  const dir = join(homedir(),'.a11vlab-weekly-updates')
  const path = 'repos/AllegroMoltoV/'+slug
  return guarded(dir,id,'refresh-'+number+'-'+head+'-'+base,()=>{
    const registry = JSON.parse(readFileSync('.reports/weekly-owners.json','utf8'))
    const live = api(path)
    if (live.full_name !== 'AllegroMoltoV/'+slug || live.id !== id || live.default_branch !== 'main' ||
        !eligible({id,slug,private:live.private,archived:live.archived,fork:live.fork},registry))
      return 'unchanged'
    const pr = api(path+'/pulls/'+number)
    if (api('user').login !== 'AllegroMoltoV' || pr.user.login !== 'dependabot[bot]' ||
        pr.state !== 'open' || pr.draft || pr.mergeable !== true ||
        pr.base.repo.full_name !== 'AllegroMoltoV/'+slug || pr.base.repo.id !== id || pr.head.repo.id !== id || pr.base.repo.archived || pr.base.repo.fork || pr.base.repo.private !== live.private ||
        pr.base.ref !== 'main' || pr.head.sha !== head || !pr.head.ref.startsWith('dependabot/') ||
        api(path+'/commits/main','--jq','{oid:.sha}').oid !== base ||
        !['behind','diverged'].includes(api(path+'/compare/'+base+'...'+head,'--jq','{state:.status}').state))
      return 'unchanged'
    const response = api('--method','PUT',path+'/pulls/'+number+'/update-branch','-f','expected_head_sha='+head)
    if (!response.message) throw Error('check remote outcome')
    return 'accepted'
  })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag,slug,num,head,base,id] = process.argv.slice(2)
  if (flag !== '--approved-refresh') throw Error('Explicit approval required')
  console.log(refresh(slug,Number(num),head,base,Number(id)))
}
