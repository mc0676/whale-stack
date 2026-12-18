// Install inside the whale preset's isolated compaction group.
import {parseChatIdFromSessionId} from './index.js'

export const name='whale-tool-history'
export const inject=['toolResultPruner']

export function apply(ctx) {
  const pilot=process.env.WHALE_PILOT_CHAT
  const all=process.env.WHALE_ALL_QQ==='1'
  if ((!all && !/^group:[1-9][0-9]*$/.test(pilot))) return
  console.info('[whale] pilot tool history ready')
  ctx.on('agent/pre-step',async ({agent,step,signal},next)=>{
    const decision=await next()
    const session=agent?.session
    if (step!==1 || signal?.aborted || decision?.kind!=='enter' ||
        (all ? !/^(group|private):[1-9][0-9]*$/.test(parseChatIdFromSessionId(session?.id)) : parseChatIdFromSessionId(session?.id)!==pilot) ||
        !decision.messages?.some(m=>m.role==='user' && m.source?.kind==='plugin:dsh-onebot'))
      return decision
    try {
      // Count text only. Native pruning preserves the log and non-text blocks.
      let size=0
      for (const seq of session.surface.nodes) {
        const event=session.eventAt(seq)
        if (event?.type!=='tool/result') continue
        for (const block of session.deriveEventMessage(event).content) {
          if (block.type==='text') size+=Buffer.byteLength(block.text)
        }
        if (size>=32768) {
          ctx.toolResultPruner.pruneSession(session)
          break
        }
      }
    } catch {
      console.warn('[whale] prior tool history pruning unavailable')
    }
    return decision
  })
}
