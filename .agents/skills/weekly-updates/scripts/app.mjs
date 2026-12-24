import { createPrivateKey, sign } from 'node:crypto'

// https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
const clockSkewSeconds = 60
const jwtLifetimeSeconds = 10 * 60
const renewBeforeMs = clockSkewSeconds * 1000
const perPage = 100 // https://docs.github.com/en/rest/apps/installations
const allowed = new Set(['metadata','contents','pull_requests','checks','statuses','deployments','vulnerability_alerts'])

function permissions(values) {
  if (values?.metadata !== 'read' || values.vulnerability_alerts !== 'read' ||
      !Object.entries(values).every(([name,level])=>allowed.has(name) && level === 'read'))
    throw Error('Unexpected GitHub App permissions')
  return values
}

function jwt(clientId,key,now) {
  const iat = Math.floor(now / 1000) - clockSkewSeconds
  const encode = obj=>Buffer.from(JSON.stringify(obj)).toString('base64url')
  const content = encode({alg:'RS256',typ:'JWT'}) + '.' +
    encode({iat,exp:iat+jwtLifetimeSeconds,iss:clientId})
  return content + '.' + sign('RSA-SHA256', Buffer.from(content), key).toString('base64url')
}

// One instance per scan. Only the short-lived installation token is passed to gh.
export function createApp({clientId,installationId,owner,privateKey}, {request=fetch,now=Date.now}={}) {
  if (typeof clientId !== 'string' || !clientId.trim() ||
      !/^[1-9]\d*$/.test(installationId) || !Number.isSafeInteger(Number(installationId)) ||
      typeof owner !== 'string' || !owner.trim()) throw Error('Invalid GitHub App configuration')
  const path = '/app/installations/' + installationId
  let key, current, refreshing
  try {
    key = createPrivateKey(privateKey)
    if (key.asymmetricKeyType !== 'rsa') throw Error()
  } catch { throw Error('Invalid GitHub App key') }

  async function api(resource,auth,body) {
    const method = body ? 'POST' : 'GET'
    let res
    try {
      res = await request('https://api.github.com'+resource, {
        method, redirect:'error', signal:AbortSignal.timeout(60000),
        headers:{Authorization:'Bearer '+auth,Accept:'application/vnd.github+json',
          'Content-Type':'application/json','X-GitHub-Api-Version':'2026-03-10'},
        body:body && JSON.stringify(body)
      })
    } catch { throw Error('GitHub App request failed') }
    if (res.status !== (body ? 201 : 200)) throw Error('GitHub App HTTP '+res.status)
    try { return await res.json() }
    catch { throw Error('Malformed GitHub App response') }
  }

  async function issue() {
    const auth = jwt(clientId,key,now())
    const install = await api(path,auth)
    if (install.id !== Number(installationId) || install.account?.login !== owner ||
        install.target_type !== 'User' || install.target_id !== install.account.id ||
        !Number.isSafeInteger(install.target_id) || install.suspended_at !== null ||
        install.repository_selection !== 'all') throw Error('Unexpected GitHub App installation')
    const grant = permissions(install.permissions)
    const session = await api(path+'/access_tokens',auth,{permissions:grant})
    const expires = Date.parse(session.expires_at)
    const actual = permissions(session.permissions)
    if (Object.keys(grant).some(k=>actual[k] !== grant[k]) ||
        Object.keys(actual).some(k=>actual[k] !== grant[k]) ||
        session.repository_selection !== 'all' || !(expires > now()+renewBeforeMs) ||
        typeof session.token !== 'string' || !session.token.trim())
      throw Error('Unexpected installation token')
    current = {token:session.token,expires,ownerId:install.target_id}
    return current
  }

  async function active() {
    if (current && current.expires > now()+renewBeforeMs) return current
    refreshing ??= issue().finally(()=>{ refreshing = undefined })
    return refreshing
  }

  async function listOwned() {
    const ids = new Set(), repos = []
    let total
    for (let page=1; ; page++) {
      const session = await active()
      const data = await api('/installation/repositories?per_page='+perPage+'&page='+page,session.token)
      total ??= data.total_count
      if (!Number.isSafeInteger(total) || total < 0 || data.total_count !== total ||
          !Array.isArray(data.repositories) || data.repositories.length !== Math.min(perPage,total-repos.length))
        throw Error('Incomplete GitHub App inventory')
      for (const x of data.repositories) {
        if (!Number.isSafeInteger(x.id) || x.id < 1 || ids.has(x.id) ||
            x.owner?.login !== owner || x.owner.id !== session.ownerId ||
            !x.name || x.full_name !== owner+'/'+x.name ||
            ![x.private,x.archived,x.fork].every(v=>typeof v === 'boolean'))
          throw Error('Unexpected GitHub App repository')
        ids.add(x.id)
        repos.push({id:x.id,slug:x.name,private:x.private,archived:x.archived,
          fork:x.fork,branch:x.default_branch})
      }
      if (repos.length === total) return repos
    }
  }

  return {listOwned, token:async ()=>(await active()).token}
}
