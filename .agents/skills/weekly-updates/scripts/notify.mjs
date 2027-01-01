import { createHash } from 'node:crypto'

const day = 86400000
const japan = 9 * 3600000
// The 2027 copyright check was completed before reminders were introduced.
const firstReminderYear = 2028
const scheduledYear = week => new Date(week * day).getUTCFullYear()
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

function link(id,slug,number) {
  const pr=number!=null
  if (pr && !/^[1-9]\d*$/.test(number)) throw Error('Invalid PR number')
  if (typeof slug!=='string' || !/^[\w.-]{1,100}$/.test(slug) || /^\.{1,2}$/.test(slug))
    return 'ID '+id+(pr?' #'+number:'')
  const path=pr?'pull/'+number:'security/dependabot'
  return '['+slug+(pr?' #'+number:'')+'](https://github.com/AllegroMoltoV/'+slug+'/'+path+')'
}

function auditLines(keys,snapshot,current) {
  // Held and empty repositories only appear in the inventory.
  const scope=new Map(snapshot.scope?.map(r=>[r.id,r.slug]))
  const groups=new Map()
  for (const key of keys) {
    const [kind,raw]=String(key).split(':')
    const id=Number(raw)
    if (!Number.isSafeInteger(id) || id<1) continue
    const r=current[id]
    let reason
    switch (kind) {
      case 'new': reason='新規リポジトリ（台帳未登録）'; break
      case 'rename': reason='リポジトリ名を変更'; break
      case 'config': reason='Dependabot 設定ファイルの変更'; break
      case 'review': reason='公開範囲や保守対象の再確認が必要'; break
      case 'empty': reason='初回コミット待ち'; break
      case 'alerts':
        reason=r?.alertsEnabled===false?'Dependabot Alerts が無効':
          r?.alertsEnabled===true?'PC の記録では Alerts が無効':'Alerts の有効状態を取得できません'
        break
      default: continue
    }
    if (!groups.has(id)) groups.set(id,[])
    groups.get(id).push(reason)
  }
  return Array.from(groups,([id,reasons])=>
    link(id,current[id]?.slug??scope.get(id))+'　'+reasons.join('、'))
}

function observe(repo, r, urgent, lines) {
  if (r.alerts) {
    const current = index(r.alerts,'number',a=>a.severity)
    const reasons=new Map()
    // Only the migration seed is silent. A new repository or a newly enabled
    // alert feed has no history and must surface its existing urgent alerts.
    for (const [number,severity] of Object.entries(current)) {
      const before = repo.alerts?.[number]
      if (before==='critical' || severity===before || !['critical','high'].includes(severity)) continue
      const reason=!repo.alerts?'初回取得':before?'重大度上昇':'新規検知'
      if (!reasons.has(reason)) reasons.set(reason,{critical:0,high:0})
      reasons.get(reason)[severity]++
      urgent[severity]++
    }
    for (const [reason,n] of reasons)
      lines.push(link(r.id,r.slug)+'　'+reason+'　Critical '+n.critical+'件、High '+n.high+'件')
    repo.alerts = current
  }
  changes(repo,'prs',r.prs,prSignature)
  // Only track transitions into, out of, or within the unverified set.
  changes(repo,'delivery',r.delivery?.filter(m=>m.status !== 'reviewed'),pendingSignature)
}

function ci(pr) {
  const results=(pr.checks??[]).map(c=>c.result)
  if (results.some(x=>['FAILURE','ERROR','TIMED_OUT','STARTUP_FAILURE','ACTION_REQUIRED'].includes(x))) return 'CI失敗'
  if (results.includes('CANCELLED')) return 'CI中止'
  if (results.some(x=>['PENDING','QUEUED','IN_PROGRESS','WAITING','REQUESTED'].includes(x))) return 'CI実行待ち・実行中'
  if (results.includes('SUCCESS') && results.every(x=>['SUCCESS','SKIPPED','NEUTRAL'].includes(x))) return 'CI成功'
  return 'CI未判定'
}

function weekly(state,snapshot,lines) {
  const counts = {prs:0,delivery:0}
  const rows=new Map(snapshot?.repos.map(r=>[String(r.id),r]))
  let open=0, pending=0, unique=0
  for (const [id,repo] of Object.entries(state.repos)) {
    const r=rows.get(id)
    const prs=new Map(r?.prs?.map(p=>[String(p.number),p]))
    const delivery=new Map(r?.delivery?.map(p=>[String(p.number),p.status]))
    const changed=new Set([...repo.changed.prs,...repo.changed.delivery])
    unique+=changed.size
    open+=prs.size
    const waiting=[...delivery.keys()].filter(n=>delivery.get(n)!=='reviewed')
    pending+=waiting.length
    for (const n of new Set([...prs.keys(),...waiting,...changed])) {
      const labels=[]
      if (repo.changed.prs.includes(n)) labels.push('PR変化')
      if (repo.changed.delivery.includes(n)) labels.push('反映状況変化')
      if (prs.has(n)) labels.push(ci(prs.get(n)))
      else if (repo.changed.prs.includes(n)) labels.push(r?.prs?'一覧外':'PR欠測')
      if (delivery.has(n)) labels.push(delivery.get(n)==='reviewed'?'反映確認済み':
        delivery.get(n)==='pending'?'反映待ち':'反映未確認')
      else if (repo.changed.delivery.includes(n)) labels.push('反映未確認')
      lines.push(link(id,r?.slug??repo.slug,n)+'　'+labels.join('・'))
    }
    for (const field of Object.keys(counts)) {
      counts[field] += repo.changed[field].length
      repo.changed[field] = []
    }
  }
  lines.unshift('期間中に変化したPR '+unique+'件'+(snapshot?'　取得分の未マージ '+open+'件、反映未確認 '+pending+'件':''))
  return counts
}

// The caller persists this state together with the outbox before sending.
export function advance(state,snapshot,now,{fromSeed=false}={}) {
  const today = Math.floor((Date.parse(now)+japan)/day)
  if (!Number.isFinite(today)) throw Error('Invalid notification time')
  if (snapshot !== null && snapshot.mode !== 'monitor') throw Error('Expected a monitor snapshot')
  const baseline = state == null
  const next = baseline ? {repos:{},failures:[],week:today,queue:[],sequence:0} : structuredClone(state)
  function add(kind,counts,lines) {
    if (baseline || (kind!=='weekly' && !Object.values(counts).some(Boolean))) return
    const item={id:String(++next.sequence),kind,counts,createdAt:new Date(now).toISOString(),status:'pending'}
    // Freeze the page boundaries before the first send, even across upgrades.
    if (lines) item.pages=paginate(message(item)+'　通知 #'+item.id,lines)
    next.queue.push(item)
  }

  let coverage
  if (!snapshot) {
    if (!next.offline) add('failure',{failures:1})
    next.offline = !baseline
    coverage={offline:1}
  } else {
    const urgent = {critical:0,high:0}
    const lines=[]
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
      if (typeof r.slug==='string' && /^[\w.-]{1,100}$/.test(r.slug)) repo.slug=r.slug
      observe(repo,r,urgent,lines)
    }
    const audits=new Map((snapshot.audit ?? []).map(key=>[digest(['audit',key]),key]))
    const fresh=[...audits].filter(([hash])=>!next.audit?.includes(hash)).map(([,key])=>key)
    add('urgent',urgent,lines)
    add('audit',{pending:fresh.length},auditLines(fresh,snapshot,current))
    add('failure',{failures:[...errors].filter(key=>!next.failures.includes(key)).length})
    // A different error for the same repository does not prove recovery.
    // Report full polling recovery only after the final outstanding issue clears.
    if (!errors.size && (next.offline || next.failures.length)) add('recovery',{recovered:1})
    next.offline = false
    // A seed may contain PC-confirmed audit items, but never mask persistent failures.
    if (!baseline) next.failures = [...errors]
    // Partial scans cannot prove that an absent audit item was cleared.
    next.audit = missing.size ? [...new Set([...(next.audit ?? []),...audits.keys()])] : [...audits.keys()]
    coverage={acquired,missing:missing.size,failures:errors.size,pending:audits.size}
  }

  // An empty change set or unavailable GitHub must not suppress the heartbeat.
  if (today >= next.week + 7) {
    const lines=[]
    const counts={...weekly(next,snapshot,lines),...coverage}
    next.week += 7 * Math.floor((today-next.week)/7)
    // Compare scheduled JST dates: a December report may be generated in January.
    const year=scheduledYear(next.week)
    if (!fromSeed && year>=firstReminderYear && year>scheduledYear(state.week))
      lines.unshift('📅 年初の定期点検　a11v lab、Easy Sync Editor、Pianistroのコピーライト表記を確認してください。')
    add('weekly',counts,lines)
  }
  return next
}

// https://docs.discord.com/developers/resources/webhook#execute-webhook
const discordLimit=2000
export function paginate(header,lines) {
  const body=[header,...lines].join('\n')
  if (body.length<=discordLimit) return [body]
  // Each page holds at least one entry, so the number of lines bounds both counters.
  const budget=discordLimit-header.length-(' '+lines.length+'/'+lines.length).length
  const pages=[]
  let part=''
  for (const line of lines) {
    if (line.length+1>budget) throw Error('Notification entry too long')
    if (part.length+1+line.length>budget) {
      pages.push(part)
      part=''
    }
    part+='\n'+line
  }
  pages.push(part)
  return pages.map((text,i)=>header+' '+(i+1)+'/'+pages.length+text)
}

export function message(item) {
  const when = new Date(Date.parse(item.createdAt)+japan).toISOString().slice(0,16).replace('T',' ')+' JST'
  function count(key) {
    const n = item.counts[key]
    if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid notification count')
    return n+'件'
  }
  switch (item.kind) {
    case 'urgent': return when+'\nCritical '+count('critical')+'、High '+count('high')
    case 'weekly': {
      const changes='今週の変化　更新PR '+count('prs')+'、反映待ちの変化 '+count('delivery')
      if (item.counts.offline===1) return when+'\n全件欠測、取得件数は未確認\n取得済みの範囲での'+changes
      // A queued report from the old collector has no coverage data.
      if (!Object.hasOwn(item.counts,'acquired')) return when+'\n'+changes
      return when+'\n取得成功 '+count('acquired')+'、欠測 '+count('missing')+
        '、障害 '+count('failures')+'、監査待ち '+count('pending')+'\n'+changes
    }
    case 'audit': return when+'\nPCでの確認が必要な項目　新規 '+count('pending')
    case 'recovery': return when+'\n日次巡回が復旧しました'
    case 'failure': return when+'\n集計失敗　新たな障害 '+count('failures')
    default: throw Error('Invalid notification type')
  }
}
