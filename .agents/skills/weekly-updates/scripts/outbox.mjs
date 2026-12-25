import { message } from './notify.mjs'

// Keep the heading visible in notification previews even without the embed.
const styles = new Map([
  ['urgent',   ['🚨 Dependabot｜緊急通知', 0xed4245]],
  ['weekly',   ['📊 Dependabot｜週次報告', 0x3498db]],
  ['failure',  ['⚠️ Dependabot｜巡回失敗', 0xf58220]],
  ['recovery', ['✅ Dependabot｜巡回復旧', 0x2ecc71]],
  ['audit',    ['⚙️ Dependabot｜設定変更の検知', 0x9b59b6]],
])

function payload(item) {
  const style=styles.get(item.kind)
  if (!style) throw Error('Invalid notification type')
  const [heading,color]=style
  const description=item.pages?.[item.sent??0]??message(item)
  return JSON.stringify({
    content:'**'+heading+'**',
    embeds:[{description,color}],
    allowed_mentions:{parse:[]},
  })
}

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
    while (item.status==='pending') {
      if (item.retryAt && item.retryAt>clock()) return
      const body=payload(item)
      item.status='sending'
      save()
      const delivered=await deliver(item,webhook,body,send,clock)
      if (delivered && item.pages && (item.sent??0)+1<item.pages.length) {
        item.sent=(item.sent??0)+1
        item.status='pending'
        save()
        continue
      }
      if (delivered) queue.splice(queue.indexOf(item),1)
      save()
      if (!delivered) return
      break
    }
  }
}

async function deliver(item,webhook,body,send,clock) {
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
        return true
      } else {
        item.status=res.status>=400 && res.status<500?'rejected':'uncertain'
      }
    } catch {
      // Transport errors can contain the URL. Never serialize the error or resend blindly.
      item.status='uncertain'
    }
    return false
}
