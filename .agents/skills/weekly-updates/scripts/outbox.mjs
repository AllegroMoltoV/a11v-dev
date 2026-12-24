import { message } from './notify.mjs'

// Reserve each send on disk. An interrupted request may already have reached Discord.
export async function flush(state, webhook, save, send=fetch, clock=Date.now) {
  const {queue}=state
  for (const item of queue) {
    if (item.status==='sending') item.status='uncertain'
  }
  save()
  if (!webhook || !queue.length) return
  if (!/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w.-]+$/.test(webhook))
    throw Error('Invalid webhook configuration')
  for (const item of [...queue]) {
    if (item.status!=='pending') continue
    if (item.retryAt && item.retryAt>clock()) break
    const body=JSON.stringify({content:message(item),allowed_mentions:{parse:[]}})
    item.status='sending'
    save()
    let delivered=false
    try {
      const res=await send(webhook+'?wait=true',{
        method:'POST',headers:{'Content-Type':'application/json'},body,
        signal:AbortSignal.timeout(30000),redirect:'error'
      })
      if (res.status===429) {
        const seconds=Number(res.headers.get('retry-after') ?? (await res.json()).retry_after)
        if (!(seconds>0 && Number.isFinite(seconds))) throw Error('Missing retry window')
        item.status='pending'
        item.retryAt=clock()+Math.ceil(seconds*1000)
      } else if (res.status===200 && (await res.json()).id) {
        delivered=true
      } else {
        item.status=res.status>=400 && res.status<500?'rejected':'uncertain'
      }
    } catch {
      // Transport errors can contain the URL. Never serialize the error or resend blindly.
      item.status='uncertain'
    }
    if (delivered) queue.splice(queue.indexOf(item),1)
    save()
    if (!delivered) break
  }
}
