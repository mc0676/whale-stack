import { shouldSkipLegacyDirectory } from './bili-platform-host.mjs';

// These are lookup keys, never executable paths or user-controlled imports.
function pathFor(name) {
  const folder = name.startsWith('qq_') ? 'qq'
    : name.startsWith('whale_') ? 'whale'
    : /^(bash|b_shell|b_terminal_.*)$/.test(name) ? 'shell'
    : /^(read_image|modlens_read_image)$/.test(name) ? 'image'
    : /^(x_search|read_page)$/.test(name) ? 'web'
    : /^(b_subagent|ask_user_question|mini_remote_status)$/.test(name) ? 'agent'
    : /^(b_(copy|delete|glob|grep|list|mkdir|move|read|write)|read|write|edit|working_directory)$/.test(name) ? 'file'
    : 'other'
  return folder+'/'+name
}

// Only already-known P1 capabilities may be listed before host activation.
const conditional = new Set(['ask_user_question','qq_group_history','qq_napcat_api',
  'qq_send_file','qq_send_forward','qq_send_image','qq_send_segments','qq_send_text',
  'qq_send_video','qq_send_voice'])
const ALWAYS_OPEN = new Set(['modlens_read_image', 'qq_send_image', 'whale_owner_dm', 'whale_browser', 'whale_video', 'whale_recent_chat', 'whale_memory', 'whale_draw', 'whale_share_video', 'whale_qq', 'whale_bili_search'])
const ALWAYS_DENY = new Set(['read_image'])
const SANDBOX_BLOCKED_FOLDERS = new Set(['shell', 'file'])

export function mountDirectory(ctx, parse, pilot=process.env.WHALE_PILOT_CHAT, opts={}) {
  const all=process.env.WHALE_ALL_QQ==='1'
  if ((!all && !/^group:[1-9][0-9]*$/.test(pilot)) || !ctx.on) return
  const states=new WeakMap()
  const active=new Set()
  function close(state) {
    if (!state || !active.delete(state)) return
    for (const release of state.releases.values()) release()
    for (const release of state.hiddenReleases ?? []) release()
    state.unregister?.()
  }
  ctx.on('dispose',()=>{ for (const state of active) close(state) })
  // DSH claims input before resolving tool schemas. pre-step would be too late.
  ctx.on('agent/inbox/claimed',({agent,turn})=>{
    if (!agent || !Number.isInteger(turn)) return
    const last=states.get(agent)
    const sid=agent.session?.id
    if (last?.turn===turn && last.sid===sid && active.has(last)) return
    close(last)
    const chatId = parse(sid)
    if (shouldSkipLegacyDirectory(chatId, opts.isBiliV1Active)) return
    if ((all ? !/^(?:(?:group|private):[1-9][0-9]*|bili:(?:owner|chat|public|comment|live|peer:[1-9]\d*))$/.test(chatId) : chatId!==pilot)) return
    const sandboxed = (chatId.startsWith('group:') || chatId.startsWith('bili:peer:')) &&
      typeof opts.isGroupSandbox === 'function' && Boolean(opts.isGroupSandbox(chatId, sid, agent))
    const state={turn,sid,releases:new Map(),hiddenReleases:[]}
    states.set(agent,state)
    active.add(state)
    try {
      const tools=agent.ctx.tools
      const names=tools.definitions(agent).map(t=>t.name)
      if (names.includes('whale_open')) return close(state)
      for (const name of names.sort()) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name==='run_code' || ALWAYS_OPEN.has(name)) continue
        // Conditional tools are evaluated by DSH at step resolution only.
        if (!conditional.has(name) && !ALWAYS_DENY.has(name) && !tools.executable(name,agent)) continue
        try {
          const pathKey=pathFor(name)
          const folder=pathKey.split('/')[0]
          const hide=ALWAYS_DENY.has(name) || (sandboxed && SANDBOX_BLOCKED_FOLDERS.has(folder))
          const release=tools.restrict({deny:[name]})
          if (hide) state.hiddenReleases.push(release)
          else state.releases.set(pathKey,release)
        } catch { /* Scope-local tools cannot be restricted by the host. */ }
      }
      if (!state.releases.size && !state.hiddenReleases.length) return close(state)
      if (!state.releases.size) return
      const paths=[...state.releases.keys()].sort()
      state.unregister=tools.register({
        name:'whale_open',
        description:'仅打开下方列出的工具，已常驻的直接调用。需要时传完整路径，每次最多3项，可分批打开。打开不执行，下一步仅用已获准工具。网页或代码先定位再按需分段读，合并独立查询，复用已有结果。\n'+paths.join(' '),
        parameters:{type:'object',additionalProperties:false,required:['paths'],properties:{
          paths:{type:'array',minItems:1,maxItems:3,items:{type:'string'}}
        }},
        output:{schema:{type:'object',additionalProperties:false,required:['text'],properties:{text:{type:'string'}}},
          render:(_,value)=>[{type:'text',text:value.text}]},
        async execute({paths:requested}={},exec) {
          if (exec?.agent!==agent || exec.signal?.aborted || agent.session?.id!==sid ||
              !active.has(state) || !Array.isArray(requested) || !requested.length || requested.length>3 ||
              requested.some(p=>!paths.includes(p)))
            return {text:JSON.stringify({status:'unavailable',hint:'仅使用当前目录完整路径，不重复打开常驻工具'})}
          if ((chatId.startsWith('group:') || chatId.startsWith('bili:peer:')) &&
              requested.some(p=>SANDBOX_BLOCKED_FOLDERS.has(p.split('/')[0])) &&
              typeof opts.verifyElevated==='function' && !(await opts.verifyElevated(chatId, sid)))
            return {text:JSON.stringify({status:'sandbox_denied',hint:'群聊默认沙箱禁止打开 shell/file 工具，需管理员发送「鲸 全权」开启完全权限后再试'})}
          if (exec?.agent!==agent || exec.signal?.aborted || agent.session?.id!==sid || !active.has(state))
            return {text:JSON.stringify({status:'unavailable',hint:'仅使用当前目录完整路径，不重复打开常驻工具'})}
          for (const path of requested) {
            state.releases.get(path)?.()
            state.releases.delete(path)
          }
          return {text:'ok'}
        }
      })
    } catch {
      close(state)
      console.warn('[whale] tool directory unavailable')
    }
  })
  ctx.on('agent/turn-stopping',({agent,turn})=>{
    const state=states.get(agent)
    if (state?.turn===turn) close(state)
  })
}
