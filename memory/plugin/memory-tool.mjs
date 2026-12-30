import { execFile } from 'node:child_process'

export function registerMemory(ctx, home, gateway, transport, bridge={}, onEvidence) {
  const bound = new WeakMap()
  function request(data, signal) {
    if (transport) return transport(data, signal)
    return new Promise(resolve => {
      const pilot=process.env.WHALE_PILOT_CHAT
      const usePilot=!pilot || (process.env.WHALE_ALL_QQ==='1' && (/^onebot-(?:group|private)-[1-9][0-9]*(?:-|$)/.test(data.session) || /^bili-whale-(?:chat|night)(?:-|$)/.test(data.session))) || (pilot.startsWith('group:') && data.session?.startsWith('onebot-group-'+pilot.slice(6)+'-'))
      const backend=usePilot ? process.env.WHALE_MEMORY_TOOL : ''
      if (!backend) {
        console.error('[whale-memory] WHALE_MEMORY_TOOL missing for session:', data.session)
        return resolve({status:'unavailable'})
      }
      const child = execFile('python3', ['-B', backend],
        { timeout: 3500, maxBuffer: 64 * 1024, signal }, (err, text) => {
          if (err) return resolve({status:err.killed?'timeout':'backend_error'})
          try { resolve(JSON.parse(text)) } catch { resolve({status:'backend_error'}) }
        })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ ...data, gateway, v:2 }))
    })
  }
  async function anchorFor(entry,signal) {
    entry.pending ??= request({op:'anchor',session:entry.session,started:entry.started,expected:entry.expected},signal)
    const value=await entry.pending
    if (typeof value==='string') return value
    if (value?.status==='ok' && value.mid) return value.mid
    entry.failure=value?.status || 'anchor_missing'
    entry.pending=null
    return ''
  }
  const str = { type: 'string' }
  const background = !!process.env.WHALE_BACKGROUND_LEDGER
  const dispose = ctx.tools.register({
    name: 'whale_memory',
    description: '仅查授权会话记忆。empty 表示本次未命中，其他错误不代表没有记忆。查人物/事件/旧话题用此工具，拉近期原话优先用 whale_recent_chat。today今天，history历史，person人物，event事件，profile人物印象分页，timeline按phrase或qq追溯事件[时间,主题,来源mid]。remember记原话，quote取原文，均传mid。翻页offset用next。'
      + 'scroll向前查本群消息。主人私聊跨群找原话用timeline+phrase，查指定群用history+groupId(纯数字字符串)，可筛qq或phrase，限可核验记录，不用qq_group_history。'
      + (background ? 'background按phrase单个主题查本群旧话题，无署名。' : ''),
    parameters: { type:'object', required:['action'], additionalProperties:false, properties:{
      action: {type:'string',enum:['today','history','scroll','person','event','timeline','profile','remember','quote',...(background?['background']:[])]},
      qq:str, phrase:str, groupId:str, mid:str, offset:{ type:'integer' }
    }},
    output: {
      schema: {type:'object',properties:{text:str},required:['text'],additionalProperties:false},
      render: (_, value) => [{type:'text',text:value.text}]
    },
    async execute(args, exec) {
      const entry = bound.get(exec?.agent)
      const status = code => ({text:JSON.stringify({status:code})})
      if (!entry || exec.signal?.aborted || entry.session !== exec.agent.session?.id) return status('forbidden')
      if (['scroll','background'].includes(args?.action) && !/^onebot-(?:group|private)-/.test(entry.session))
        return status('group_required')
      try {
        const mid=await anchorFor(entry,exec.signal)
        if (bound.get(exec.agent)!==entry || exec.signal?.aborted) return status('cancelled')
        if (!mid) return status(entry.failure || 'anchor_missing')
        const value=await request({op:'run',session:entry.session,mid,args,
          ...(entry.session.startsWith('bili-whale-')?{turnStamp:entry.started}:{})},exec.signal)
        if (bound.get(exec.agent)!==entry || exec.signal?.aborted) return status('cancelled')
        if (typeof value==='string') return value ? {text:value} : status('empty')
        if(value?.status==='ok' && value.text && Array.isArray(value.evidence)){
          try{
            onEvidence?.(exec.agent,value.evidence,receipts=>
              request({op:'usage',session:entry.session,receipts}).catch(()=>{}))
          }catch{}
        }
        return value?.status==='ok' && value.text ? {text:value.text} : status(value?.status || 'backend_error')
      } catch { return status('backend_error') }
    }
  })
  ctx.on('dispose', () => { if (typeof dispose==='function') dispose() })
  const leave = ctx.tools.register({
    name:'whale_leave',
    description:'退出当前群话题，冷却期内不再主动加入。不会代发消息。',
    parameters:{type:'object',properties:{},additionalProperties:false},
    output:{
      schema:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false},
      render:(_,value)=>[{type:'text',text:value.ok?'ok':'unavailable'}]
    },
    async execute(_,exec) {
      const entry=bound.get(exec?.agent)
      if (!entry || exec.signal?.aborted || entry.session!==exec.agent.session?.id) return {ok:false}
      const mid=await anchorFor(entry,exec.signal)
      const group=/^onebot-group-([1-9]\d*)-/.exec(entry.session)
      if (!mid || !group || entry!==bound.get(exec.agent) || exec.signal?.aborted) return {ok:false}
      try {
        const headers={'Content-Type':'application/json'}
        if (bridge.accessToken) headers.Authorization='Bearer '+bridge.accessToken
        const base=String(bridge.bridgeUrl || 'http://127.0.0.1:3010/bridge').replace(/\/+$/,'')
        const res=await fetch(base+'/attention/leave',{method:'POST',headers,signal:AbortSignal.timeout(750),
          body:JSON.stringify({sessionId:entry.session,mid,chatId:'group:'+group[1]})})
        return {ok:res.ok && (await res.json()).ok===true}
      } catch { return {ok:false} }
    }
  })
  ctx.on('dispose',()=>{ if (typeof leave==='function') leave() })
  return (agent,expected) => {
    const session = agent?.session?.id || ''
    const trusted = new Set((process.env.WHALE_TRUSTED_QQS || '').split(',').map(s => s.trim()).filter(Boolean))
    const priv = session.match(/^onebot-private-([1-9]\d*)-/)
    if (/^onebot-group-[1-9]\d*-.+$/.test(session) || (priv && trusted.has(priv[1])) || (/^bili-whale-(?:chat|night)(?:-|$)/.test(session) && trusted.size)) {
      bound.set(agent,{session,started:Date.now(),expected:session.startsWith('onebot-') ? expected : undefined})
    } else if (agent) {
      bound.delete(agent)
    }
  }
}
