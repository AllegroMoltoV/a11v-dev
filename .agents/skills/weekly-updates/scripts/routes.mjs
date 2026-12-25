import { existsSync, readFileSync } from 'node:fs'

const names = values => Array.isArray(values) && values.length > 0 &&
  values.every(v => typeof v === 'string' && v.trim()) && new Set(values).size === values.length
const same = (a,b) => names(a) && names(b) && a.length === b.length && a.every(v=>b.includes(v))

// Only the PC reads the private inventory. A target can be unaffected, never silently omitted.
export function auditRoutes(owners, routes, evidence, observation, ids=[]) {
  const held = new Set()
  for (const owner of owners.repos) {
    const {id,slug} = owner
    if (owner.status !== 'active' || (ids.length && !ids.includes(id))) continue
    const entries = routes.repos.filter(r=>r.id===id)
    const route = entries[0]
    if (entries.length!==1 || route.slug!==slug || !names(route.targets)) {
      held.add(id)
      continue
    }
    const history = observation.repos.find(r=>r.id===id && r.slug===slug)
    const seen = new Set()
    for (const row of evidence.filter(e=>e.id===id)) {
      const merged = history?.merged?.find(p=>p.number===row.number && p.sha===row.sha)
      // Older deliveries retain the destinations in force at their merge.
      const old = route.prior?.find(p=>p.number===row.number && p.sha===row.sha)
      if (!merged || !row.sha || !history.branch || merged.branch!==history.branch || (!merged.bot && row.manual!==true) ||
          seen.has(row.number) || !same(old ? old.targets : route.targets,row.expected) ||
          !Array.isArray(row.targets) || !same(row.expected,row.targets.map(t=>t.target))) held.add(id)
      seen.add(row.number)
    }
  }
  return [...held]
}

export function checkLocalRoutes(owners,evidence,observation,ids) {
  const path='.reports/weekly-routes.json'
  const routes=existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : {repos:[]}
  const held=auditRoutes(owners,routes,evidence,observation,ids)
  if (held.length) console.error('Delivery routes require review for IDs:',held.join(','))
  return held
}
