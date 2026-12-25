import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { history, deployment, delivery } from './delivery.mjs'

const run = promisify(execFile)
const owner = 'AllegroMoltoV'
const read = p => JSON.parse(readFileSync(p, 'utf8'))
const gh=(...args)=>request(null,...args)
async function request(app,...args) {
  const env=app ? {...process.env,GH_TOKEN:await app.token()} : process.env
  const { stdout, stderr } = await run('gh', ['api', '--hostname', 'github.com', ...args],
    { env, timeout: 60000, maxBuffer: 12 * 1024 * 1024, windowsHide: true })
  if (stderr.trim()) throw Error('GitHub CLI warning')
  const data = JSON.parse(stdout)
  if (data.errors) throw Error('GitHub API error')
  return data
}

function uniqueBy(items, key) {
  const map = new Map()
  for (const item of items) {
    const k = item[key]
    if (!Number.isSafeInteger(k) || k < 1 || map.has(k)) throw Error('Invalid or duplicate ' + key)
    map.set(k,item)
  }
  return map
}

export function eligible(repo, registry) {
  const known = uniqueBy(registry.repos,'id').get(repo.id)
  return known?.status === 'active' && known.slug === repo.slug &&
    known.private === repo.private && known.archived === false && known.fork === false && repo.archived === false && repo.fork === false &&
    registry.approved.includes(repo.id)
}

export function inventory(current, registry) {
  const known = uniqueBy(registry.repos,'id')
  const live = uniqueBy(current,'id')
  const repos = [], issues = []
  for (const repo of current) {
    const previous = known.get(repo.id)
    if (!previous) issues.push('added:' + repo.id)
    else if (previous.slug !== repo.slug || previous.private !== repo.private || previous.fork !== repo.fork ||
        previous.archived !== repo.archived || !['active','ended'].includes(previous.status) ||
        (previous.status === 'active' && repo.archived)) issues.push('changed:' + repo.id)
    else if (previous.status === 'active')
      repos.push({...repo, observe:!eligible(repo,registry)})
  }
  const missing = [...known.keys()].filter(id=>!live.has(id))
  for (const id of missing) issues.push('missing:' + id)
  const excluded = current.filter(x=>known.get(x.id)?.status==='ended').map(x=>x.id)
  return { repos, issues, missing, excluded }
}

// Only monitoring can discover targets. Never feed discovered IDs into write approval.
export function monitorScope(current,registry,previous) {
  const known=uniqueBy(registry.repos,'id')
  const live=uniqueBy(current,'id')
  const seen=uniqueBy(previous?.scope ?? previous?.repos ?? [],'id')
  const repos=[], issues=[], audit=[], missing=[], scope=[]
  const excluded=new Set(registry.repos.filter(x=>x.status==='ended').map(x=>x.id))
  for(const id of new Set([...known.keys(),...seen.keys(),...live.keys()])) {
    const decision=known.get(id), old=seen.get(id), repo=live.get(id)
    if(excluded.has(id)) continue
    if(!repo) {
      missing.push(id)
      issues.push('missing:'+id)
      scope.push({id,held:true,decision:old?.decision??decision?.revision})
      continue
    }
    if(['private','archived','fork'].some(k=>typeof repo[k]!=='boolean') ||
       !/^[\w.-]+$/.test(repo.slug)) throw Error('Invalid repository identity')
    const {slug,archived,fork}=repo
    const item={id,slug,archived,fork,private:repo.private,decision:decision?.revision}
    scope.push(item)
    if(archived) { excluded.add(id); continue }
    const changed=decision && (decision.status!=='active'||decision.private!==repo.private||
      decision.fork!==fork||decision.archived!==false)
    const confirmed=decision && Number.isSafeInteger(decision.revision) && decision.revision>(old?.decision??0)
    if(changed || (!decision && repo.private) ||
       (old && !confirmed && (old.held||old.archived||old.private!==repo.private||old.fork!==fork))) {
      item.held=true
      audit.push('review:'+id)
      continue
    }
    if(!decision) audit.push('new:'+id)
    else if(decision.slug!==slug) audit.push('rename:'+id+':'+slug)
    repos.push({...repo,observe:true})
  }
  return {repos,issues,audit,missing,scope,excluded:[...excluded]}
}

async function listOwned() {
  const pages = await gh('user/repos?affiliation=owner&per_page=100','--paginate','--slurp')
  return pages.flat().map(x=>{
    if (x.owner.login !== owner || x.full_name !== owner+'/'+x.name) throw Error('Check gh account')
    return {id:x.id,slug:x.name,private:x.private,archived:x.archived,fork:x.fork,branch:x.default_branch}
  })
}

export function alertDelta(before, current) {
  if (!before || !current) return null
  const prev = uniqueBy(before,'number'), now = uniqueBy(current,'number')
  return {
    opened:[...now.keys()].filter(n=>!prev.has(n)),
    noLongerOpen:[...prev.keys()].filter(n=>!now.has(n))
  }
}

// Keep the last successful observation separate from the live result.
export function record(repo, previous, field, value, time) {
  if (previous && repo.id !== previous.id) throw Error('Repository mismatch')
  const last = previous?.lastSuccess?.[field] ?? null
  repo[field] = value
  repo.lastSuccess ??= {}
  repo.lastSuccess[field] = value === null ? last : {time, value}
  if (field === 'alerts') repo.alertDelta = alertDelta(last?.value,value)
}

export async function openAlerts(root, id, request=gh) {
  const pages = await request(root+'/dependabot/alerts?state=open&per_page=100','--paginate','--slurp')
  if (!pages.length || !pages.every(Array.isArray)) throw Error('Incomplete alerts')
  const alerts = pages.flat().map(a=>{
    if (a.state !== 'open' || (a.repository && a.repository.id !== id)) throw Error('Invalid alert')
    const {security_advisory:adv,security_vulnerability:v,dependency:dep} = a
    return { number:a.number, advisory:adv.ghsa_id, severity:adv.severity,
      package:dep.package.name, path:dep.manifest_path, scope:dep.scope,
      patched:v.first_patched_version?.identifier ?? null }
  })
  uniqueBy(alerts,'number')
  return alerts
}

// Success is evidence for review, never authorization. A skipped job needs an explanation.
export function decide(repo, pr) {
  const reasons = []
  if (repo.observe || repo.archived) reasons.push('observe-only')
  if (repo.errors.length) reasons.push('incomplete')
  if (pr.baseRefName !== repo.branch || pr.baseRefOid !== repo.sha) reasons.push('base')
  if (pr.mergeable !== 'MERGEABLE' || pr.isDraft) reasons.push('mergeability')
  if (pr.reviewDecision === 'CHANGES_REQUESTED') reasons.push('changes-requested')
  if (!pr.checks.length) reasons.push('no-ci')
  for (const c of pr.checks) {
    if (c.result !== 'SUCCESS') reasons.push(c.name + ':' + c.result)
  }
  for (const n of repo.required ?? []) {
    if (!pr.checks.some(c => c.name === n)) reasons.push('required:' + n)
  }
  if (pr.reviewDecision === 'REVIEW_REQUIRED') reasons.push('review-required')
  return { decision: reasons.length ? 'hold' : 'manual-review', reasons }
}

async function inspect(entry, previous, monitor, flags, gh) {
  const r = { ...entry, errors: [] }
  const root = 'repos/' + owner + '/' + r.slug
  async function attempt(label, fn) {
    try { return await fn() } catch (e) {
      const status = e.stderr?.match(/HTTP \d{3}/)?.[0] ?? 'unavailable'
      r.errors.push(label + ':' + status)
      if (!flags) console.error(r.slug, label, status)
      return null
    }
  }
  const query = 'query($name:String!,$after:String){repository(owner:"AllegroMoltoV",name:$name){' +
    'databaseId nameWithOwner isEmpty isFork isArchived isPrivate autoMergeAllowed defaultBranchRef{name target{oid}} ' +
    'y:object(expression:"HEAD:.github/dependabot.yml"){...on Blob{oid}} yaml:object(expression:"HEAD:.github/dependabot.yaml"){...on Blob{oid}} ' +
    'pullRequests(first:25,states:OPEN,after:$after){pageInfo{endCursor hasNextPage} nodes{' +
    'number author{login} baseRefName baseRefOid headRefOid mergeable isDraft reviewDecision ' +
    'commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){totalCount nodes{' +
    '...on CheckRun{name conclusion status} ...on StatusContext{context state}}}}}}}}}}}'
  const prs = await attempt('inventory', async () => {
    const out = []
    const cursors = new Set()
    let after
    do {
      const args = ['graphql','-f','query='+query,'-f','name='+r.slug]
      if (after) args.push('-f','after='+after)
      const z = (await gh(...args)).data.repository
      if (z.databaseId !== entry.id || z.isFork !== entry.fork || z.isArchived !== entry.archived || z.isPrivate !== entry.private || z.nameWithOwner !== owner+'/'+r.slug || (r.sha && r.sha !== z.defaultBranchRef.target.oid))
        throw Error('repository changed')
      if(z.isEmpty && !z.defaultBranchRef) { r.empty=true; return [] }
      Object.assign(r, { id:z.databaseId, private:z.isPrivate, archived:z.isArchived,
        branch:z.defaultBranchRef.name, sha:z.defaultBranchRef.target.oid,
        autoMerge:z.autoMergeAllowed, config:!!(z.y || z.yaml),
        configOid:[z.y?.oid??'-',z.yaml?.oid??'-'].join(':') })
      for (const p of z.pullRequests.nodes) {
        if (!p.author) throw Error('missing author')
        if (p.author.login !== 'dependabot') continue
        const commit = p.commits.nodes[0].commit
        const checks = commit.statusCheckRollup?.contexts
        if (commit.oid !== p.headRefOid || checks?.totalCount !== checks?.nodes.length)
          throw Error('incomplete checks')
        const { commits, ...pr } = p
        pr.checks = (checks?.nodes ?? []).map(c => ({
          name:c.name ?? c.context, result:c.conclusion ?? c.state ?? c.status ?? 'UNKNOWN'
        }))
        out.push(pr)
      }
      const page = z.pullRequests.pageInfo
      if (page.hasNextPage && (!page.endCursor || cursors.has(page.endCursor))) throw Error('cursor')
      cursors.add(page.endCursor)
      after = page.hasNextPage && page.endCursor
    } while (after)
    uniqueBy(out,"number")
    return out
  })
  if(r.empty || !r.sha) return {...r,prs:null,alerts:null,lastSuccess:previous?.lastSuccess??{}}
  const time = new Date().toISOString()
  record(r,previous,'prs',prs,time)
  const enabled = r.archived ? null : await attempt('alert-state', async ()=>{
    if (flags) {
      return flags[r.id] ?? null
    }
    const query = 'query($name:String!){repository(owner:"AllegroMoltoV",name:$name){databaseId hasVulnerabilityAlertsEnabled}}'
    const z = (await gh('graphql','-f','query='+query,'-f','name='+r.slug)).data.repository
    if (z.databaseId !== r.id || typeof z.hasVulnerabilityAlertsEnabled !== 'boolean') throw Error('Unknown state')
    return z.hasVulnerabilityAlertsEnabled
  })
  r.alertsEnabled = enabled
  let disabled=false
  const alerts = (!flags && enabled === false) || r.archived ? null : await attempt('alerts',async ()=>{
    let values
    try {
      values=await openAlerts(root,r.id,gh)
    } catch(e) {
      // A generic 403 may also mean lost permissions or rate limiting.
      if(!flags || e.stderr?.trim()!=='gh: Dependabot alerts are disabled for this repository. (HTTP 403)') throw e
      values=null
    }
    const identity = await gh(root,'--jq','{id:.id,name:.full_name}')
    if (identity.id !== entry.id || identity.name !== owner+'/'+entry.slug) throw Error('Repository changed')
    disabled=values===null
    return values
  })
  if(flags) {
    r.alertsEnabled=disabled ? false : alerts===null ? null : true
    r.lastAuditedEnabled=enabled
  }
  record(r,previous,'alerts',alerts,new Date().toISOString())
  if (monitor || r.archived) return r
  r.fixes = await attempt('fixes', () => gh(root+'/automated-security-fixes'))
  const rules = await attempt('rules', () => gh(root+'/rules/branches/'+encodeURIComponent(r.branch)+'?per_page=100','--paginate','--slurp'))
  if (rules) {
    const ps = rules.flat().filter(x => x.type === 'pull_request')
    r.approvals = ps.length ? Math.max(...ps.map(x=>x.parameters.required_approving_review_count)) : null
    r.required = rules.flat().flatMap(x => x.parameters?.required_status_checks?.map(t=>t.context) ?? [])
  }
  if (r.sha) r.files = await attempt('tree', async () => {
    const tree = await gh(root+'/git/trees/'+r.sha+'?recursive=1')
    if (tree.truncated) throw Error('tree truncated')
    return tree.tree.map(t=>t.path).filter(p=>/^\.github\/workflows\/.*\.ya?ml$|(^|\/)(package(-lock)?\.json|pyproject\.toml|requirements[^/]*\.txt|Cargo\.(toml|lock)|go\.mod|Dockerfile|Gemfile|composer\.json|.*\.csproj|pom\.xml|build\.gradle|vcpkg\.json|CMakeLists\.txt)$/.test(p))
  })
  if (prs) r.prs = prs.map(p=>({...p,...decide(r,p)}))
  return r
}

export async function collect(entry,previous,monitor,evidence,flags,api=gh) {
  const start = new Date().toISOString()
  const r = await inspect(entry,previous,monitor,flags,api)
  if (!r.sha) return r
  for (const [field,fetch] of [['merged',history],['deployment',(repo,_,api)=>deployment(repo,api)]]) {
    let value=null
    try { value=await fetch(r,previous,api,start,evidence) }
    catch { r.errors.push(field+':unavailable'); if (!flags) console.error(r.slug,field,'unavailable') }
    record(r,previous,field,value,start)
  }
  r.delivery=delivery(r,evidence)
  if (!monitor && r.prs) r.prs=r.prs.map(p=>({...p,...decide(r,p)}))
  return r
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--replay' && args.length === 2) {
    const snapshot = read(args[1])
    if (snapshot.mode !== 'review') throw Error('Replay requires a PC review snapshot')
    for (const r of snapshot.repos) {
      if (!r.prs) { console.log(r.slug, 'unavailable'); continue }
      for (const m of r.delivery ?? []) console.log(r.slug,m.number,'delivery',m.status)
      for (const p of r.prs) console.log(r.slug, p.number, JSON.stringify(decide(r,p)))
    }
    return
  }
  const monitor = args[0] === '--monitor'
  if (monitor) args.shift()
  if (args.length && (args[0] !== '--previous' || args.length !== 2)) throw Error('Expected [--monitor] [--previous FILE]')
  const previous = args.length ? read(args[1]) : null
  const mode = monitor ? 'monitor' : 'review'
  if (previous && previous.mode !== mode) throw Error('Snapshot mode mismatch')
  const registry = read('.reports/weekly-owners.json')
  const file='.reports/weekly-delivery.json'
  const evidence=existsSync(file)?read(file):[]
  if (!Array.isArray(evidence)) throw Error('Invalid delivery records')
  const result = await scan({registry,evidence,previous,mode})
  const {checkLocalRoutes}=await import('./routes.mjs')
  const held=checkLocalRoutes(registry,evidence,result)
  for (const repo of result.repos) {
    if (!held.includes(repo.id)) continue
    repo.errors.push('routes:unverified')
    if (!monitor && repo.prs) repo.prs=repo.prs.map(p=>({...p,...decide(repo,p)}))
    for (const row of repo.delivery??[]) if(row.status==='reviewed') row.status='pending'
  }
  for (const id of held) if(!result.repos.some(r=>r.id===id)) result.issues.push('routes:'+id)
  console.log(JSON.stringify(result,null,2))
  if (incomplete(result)) process.exitCode=2
}

export function incomplete(snapshot) {
  return snapshot.issues.length > 0 || snapshot.repos.some(r=>r.errors.length)
}

export async function scan({registry,evidence,previous,mode,flags,app,checks={},list=listOwned,api}) {
  const monitor=mode==='monitor'
  if ((flags || app) && !monitor) throw Error('PC settings require monitor mode')
  if (previous && previous.mode!==mode) throw Error('Snapshot mode mismatch')
  const prior=uniqueBy(previous?.repos ?? [],'id')
  for(const [key,lastSuccess] of Object.entries(previous?.checkpoints??{})) {
    const id=Number(key)
    if(!prior.has(id)) prior.set(id,{id,lastSuccess})
  }
  const current=await (app ? app.listOwned() : list())
  const call=api ?? (app ? (...args)=>request(app,...args) : gh)
  const {repos,...rest}=monitor ? monitorScope(current,registry,previous) : inventory(current,registry)
  const result = {mode,started:new Date().toISOString(), ...rest, repos:[]}
  for (let i=0;i<repos.length;i+=3) {
    const batch = repos.slice(i,i+3)
    const rows=await Promise.all(batch.map(e=>collect(e,prior.get(e.id),monitor,evidence,app?flags??{}:undefined,call)))
    for (const row of rows) {
      if (monitor) {
        const check=checks[row.id]
        if(row.empty) {
          result.audit.push('empty:'+row.id)
          continue
        }
        if(row.configOid && check && check.configOid!==row.configOid)
          result.audit.push('config:'+row.id+':'+row.configOid)
        if(row.alertsEnabled!==true || (check && flags?.[row.id]===false)) result.audit.push('alerts:'+row.id)
      }
      result.repos.push(row)
    }
  }
  if(monitor) {
    // Retain per-field checkpoints across absence or quarantine without collecting details.
    const checkpoints={}
    const observed=new Set(result.repos.map(r=>r.id))
    for(const {id} of rest.scope.filter(x=>!x.archived&&!observed.has(x.id))) {
      const last=prior.get(id)?.lastSuccess
      if(last) checkpoints[id]=last
    }
    result.checkpoints=checkpoints
  }
  return result
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
