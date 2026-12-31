// Read only. A matching deployment is a lead, not proof of production health.
const query = `query($name:String!,$after:String){
  repository(owner:"AllegroMoltoV",name:$name){
    databaseId nameWithOwner isPrivate isArchived isFork defaultBranchRef{name target{oid}}
    pullRequests(first:100,states:MERGED,orderBy:{field:UPDATED_AT,direction:DESC},after:$after){
      pageInfo{endCursor hasNextPage}
      nodes{number updatedAt mergedAt baseRefName headRefName author{login} mergeCommit{oid}}
    }
  }
}`

export async function history(repo, previous, request, start, evidence=[]) {
  const old = previous?.lastSuccess?.merged
  const manual=evidence.filter(x=>x.id===repo.id && x.manual===true)
  const rescan=manual.some(x=>!old?.value.some(p=>p.number===x.number))
  const since = old && Date.parse(old.time)
  if (old && (!Number.isFinite(since) || since > Date.parse(start))) throw Error('Invalid checkpoint')
  const rows = new Map((old?.value ?? []).map(x=>[x.number,x]))
  const seen = new Set()
  let after
  do {
    const args=['graphql','-f','query='+query,'-f','name='+repo.slug]
    if (after) args.push('-f','after='+after)
    const r=(await request(...args)).data.repository
    if (!repo.sha || r.databaseId!==repo.id || r.nameWithOwner!=='AllegroMoltoV/'+repo.slug ||
        r.isPrivate!==repo.private || r.isArchived!==repo.archived || r.isFork!==repo.fork ||
        r.defaultBranchRef.name!==repo.branch || r.defaultBranchRef.target.oid!==repo.sha)
      throw Error('History identity changed')
    const {nodes,pageInfo}=r.pullRequests
    for (const p of nodes) {
      const tracked=manual.some(x=>x.number===p.number)
      if (!tracked && p.author?.login!=='dependabot' && !p.headRefName?.startsWith('dependabot/')) continue
      if (!p.mergedAt || !Number.isSafeInteger(p.number)) throw Error('Invalid merge')
      rows.set(p.number,{number:p.number, mergedAt:p.mergedAt, branch:p.baseRefName,
        sha:p.mergeCommit?.oid ?? null, bot:p.author?.login==='dependabot'})
    }
    if (!pageInfo.hasNextPage || (!rescan && old && Date.parse(nodes.at(-1)?.updatedAt)<since)) break
    after=pageInfo.endCursor
    if (!after || seen.has(after)) throw Error('Incomplete history')
    seen.add(after)
  } while (after)
  if (manual.some(x=>!rows.has(x.number))) throw Error('Missing manual merge')
  return [...rows.values()].sort((a,b)=>b.mergedAt.localeCompare(a.mergedAt))
}

export async function deployment(repo,request) {
  const q=`query($name:String!){repository(owner:"AllegroMoltoV",name:$name){
    databaseId latestRelease{tagName publishedAt}
    deployments(first:3,orderBy:{field:CREATED_AT,direction:DESC}){
      nodes{environment commitOid createdAt latestStatus{state createdAt}}
    }
  }}`
  const r=(await request('graphql','-f','query='+q,'-f','name='+repo.slug)).data.repository
  if(r.databaseId!==repo.id) throw Error('Deployment identity changed')
  return {release:r.latestRelease, recent:r.deployments.nodes}
}

function superseded(repo,t) {
  if(t.result==='unaffected') return false
  if(repo.deployment===null) return true
  const checked=Date.parse(t.checkedAt)
  const {recent=[],release}=repo.deployment??{}
  if(Date.parse(release?.publishedAt)>checked) return true
  // Preview builds can fill the entire three-entry window and hide a rollback.
  // Ignore them only while the last successful production deployment is visible.
  const production=recent.find(d=>d.environment?.toLowerCase()==='production')
  const covered=production?.latestStatus?.state==='SUCCESS' &&
    Date.parse(production.createdAt)<=checked && Date.parse(production.latestStatus.createdAt)<=checked
  return recent.some(d=>{
    if(covered && d.environment?.toLowerCase()==='preview') return false
    return Date.parse(d.createdAt)>checked || Date.parse(d.latestStatus?.createdAt)>checked
  })
}

export function delivery(repo, evidence) {
  if (!repo.merged) return null
  return repo.merged.map(pr=>{
    const matches=evidence.filter(x=>x.id===repo.id && x.number===pr.number && x.sha===pr.sha)
    const row=matches.length===1 && pr.sha && (pr.bot || matches[0].manual===true) ? matches[0] : null
    const targets=row?.targets
    if (!Array.isArray(targets) || !targets.length ||
        new Set(targets.map(x=>x.target)).size!==targets.length)
      return {...pr,status:'unknown'}
    const checked=Array.isArray(row.expected) && row.expected.length===targets.length &&
      new Set(row.expected).size===targets.length && row.expected.every(name=>targets.some(t=>t.target===name)) &&
      targets.every(t=>t.target?.trim() && t.proof?.trim() && !superseded(repo,t) &&
      Date.parse(t.checkedAt)>=Date.parse(pr.mergedAt) && Date.parse(t.checkedAt)<=Date.now() &&
      ['verified','unaffected'].includes(t.result))
    return {...pr,targets,status:checked?'reviewed':'pending'}
  })
}
