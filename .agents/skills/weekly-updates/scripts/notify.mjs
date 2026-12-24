import { createHash } from 'node:crypto'

const day = 86400000
const japan = 9 * 3600000
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function index(rows, key, value) {
  const result = {}
  for (const row of rows) {
    const n = row[key]
    if (!Number.isSafeInteger(n) || n < 1 || Object.hasOwn(result,n)) throw Error('Invalid monitor ID')
    result[n] = value(row)
  }
  return result
}

// A PR may open and close between weekly reports. Count each changed PR once.
function changes(repo, field, rows, signature) {
  if (!rows) return
  const current = index(rows,'number',signature)
  const previous = repo[field]
  if (previous) {
    const changed = new Set(repo.changed[field])
    for (const number of Object.keys({...previous,...current})) {
      if (current[number] !== previous[number]) changed.add(number)
    }
    repo.changed[field] = [...changed]
  }
  repo[field] = current
}

function prSignature(p) {
  return digest([p.headRefOid,p.isDraft,p.reviewDecision,
    (p.checks ?? []).map(c=>JSON.stringify([c.name,c.result])).sort()])
}

function pendingSignature(p) {
  return digest([p.sha,p.status,
    (p.targets ?? []).map(t=>JSON.stringify([t.target,t.result])).sort()])
}

function observe(repo, r, urgent) {
  if (r.alerts) {
    const current = index(r.alerts,'number',a=>a.severity)
    // Only the migration seed is silent. A new repository or a newly enabled
    // alert feed has no history and must surface its existing urgent alerts.
    for (const [number,severity] of Object.entries(current)) {
      const before = repo.alerts?.[number]
      if (severity === 'critical' && before !== 'critical') urgent.critical++
      if (severity === 'high' && before !== 'critical' && before !== 'high') urgent.high++
    }
    repo.alerts = current
  }
  changes(repo,'prs',r.prs,prSignature)
  // Only track transitions into, out of, or within the unverified set.
  changes(repo,'delivery',r.delivery?.filter(m=>m.status !== 'reviewed'),pendingSignature)
}

function weekly(state) {
  const counts = {prs:0,delivery:0}
  for (const repo of Object.values(state.repos)) {
    for (const field of Object.keys(counts)) {
      counts[field] += repo.changed[field].length
      repo.changed[field] = []
    }
  }
  return counts
}

// The caller persists this state together with the outbox before sending.
export function advance(state,snapshot,now) {
  const today = Math.floor((Date.parse(now)+japan)/day)
  if (!Number.isFinite(today)) throw Error('Invalid notification time')
  if (snapshot !== null && snapshot.mode !== 'monitor') throw Error('Expected a monitor snapshot')
  const baseline = state == null
  const next = baseline ? {repos:{},failures:[],week:today,queue:[],sequence:0} : structuredClone(state)
  function add(kind,counts) {
    if (baseline || (kind!=='weekly' && !Object.values(counts).some(Boolean))) return
    next.queue.push({id:String(++next.sequence),kind,counts,createdAt:new Date(now).toISOString(),status:'pending'})
  }

  let coverage
  if (!snapshot) {
    if (!next.offline) add('failure',{failures:1})
    next.offline = !baseline
    coverage={offline:1}
  } else {
    const urgent = {critical:0,high:0}
    const errors = new Set(snapshot.issues.map(issue=>digest(['inventory',issue])))
    const excluded = new Set(snapshot.excluded ?? [])
    for (const id of excluded) delete next.repos[id]
    const current = index(snapshot.repos,'id',r=>r)
    const missing=new Set(snapshot.missing ?? [])
    let acquired=0
    for (const r of Object.values(current)) {
      if (excluded.has(r.id)) continue
      if (r.errors?.length) missing.add(r.id)
      else acquired++
      for (const reason of r.errors ?? []) {
        if (reason === 'missing' && snapshot.issues.includes('missing:'+r.id)) continue
        errors.add(digest([r.id,reason]))
      }
      const repo = next.repos[r.id] ??= {changed:{prs:[],delivery:[]}}
      observe(repo,r,urgent)
    }
    const audits=new Set((snapshot.audit ?? []).map(key=>digest(['audit',key])))
    add('urgent',urgent)
    add('audit',{pending:[...audits].filter(key=>!next.audit?.includes(key)).length})
    add('failure',{failures:[...errors].filter(key=>!next.failures.includes(key)).length})
    // A different error for the same repository does not prove recovery.
    // Report full polling recovery only after the final outstanding issue clears.
    if (!errors.size && (next.offline || next.failures.length)) add('recovery',{recovered:1})
    next.offline = false
    // A seed may contain PC-confirmed audit items, but never mask persistent failures.
    if (!baseline) next.failures = [...errors]
    // Partial scans cannot prove that an absent audit item was cleared.
    next.audit = missing.size ? [...new Set([...(next.audit ?? []),...audits])] : [...audits]
    coverage={acquired,missing:missing.size,failures:errors.size,pending:audits.size}
  }

  // An empty change set or unavailable GitHub must not suppress the heartbeat.
  if (today >= next.week + 7) {
    add('weekly',{...weekly(next),...coverage})
    next.week += 7 * Math.floor((today-next.week)/7)
  }
  return next
}

// Never interpolate an identifier, advisory, URL or diagnostic from the snapshot.
export function message(item) {
  const when = new Date(Date.parse(item.createdAt)+japan).toISOString().slice(0,16).replace('T',' ')+' JST'
  function count(key) {
    const n = item.counts[key]
    if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid notification count')
    return n+'件'
  }
  switch (item.kind) {
    case 'urgent': return when+'\n新規検知・重大度の上昇　Critical '+count('critical')+'、High '+count('high')
    case 'weekly': {
      const changes='今週の変化　更新PR '+count('prs')+'、反映待ちの変化 '+count('delivery')
      if (item.counts.offline===1) return when+'\n週次巡回報告　全件欠測、取得件数は未確認\n取得済みの範囲での'+changes
      // A queued report from the old collector has no coverage data.
      if (!Object.hasOwn(item.counts,'acquired')) return when+'\n'+changes
      return when+'\n週次巡回報告　取得成功 '+count('acquired')+'、欠測 '+count('missing')+
        '、障害 '+count('failures')+'、監査待ち '+count('pending')+'\n'+changes
    }
    case 'audit': return when+'\nPCでの確認が必要な項目　新規 '+count('pending')
    case 'recovery': return when+'\n日次巡回が復旧しました'
    case 'failure': return when+'\n集計失敗　新たな障害 '+count('failures')
    default: throw Error('Invalid notification type')
  }
}
