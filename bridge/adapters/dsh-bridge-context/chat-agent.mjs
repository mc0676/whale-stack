// A chat profile for the existing whale preset. Keep the session and its
// permission model intact, including workspace and third-party instructions.
const desktop = new Set(['harness:source', 'app:web-surface'])
const coding = new Set(['tool:bash', 'tool:read', 'tool:write', 'tool:edit', 'tool:apply_patch'])

export function chatPresentation(input, visible) {
  if (!Array.isArray(input?.sections) || !Array.isArray(input.contexts) ||
      !input.sections.some(s=>s.name==='whale:persona-card' && s.text?.trim())) return input
  const directory = visible?.has('whale_open')
  const sections = input.sections.filter(({name}) =>
    !desktop.has(name) && (!directory || !coding.has(name) || visible.has(name.slice(5))))
  const contexts = input.contexts.filter(({name})=>!desktop.has(name))
  return {...input, sections, contexts}
}

export function mountChatAgent(ctx, parse, pilot=process.env.WHALE_PILOT_CHAT) {
  const all=process.env.WHALE_ALL_QQ==='1'
  if ((!all && !/^group:[1-9][0-9]*$/.test(pilot)) || typeof ctx.on!=='function') return
  ctx.on('system-prompt/assemble', async (_, context, next) => {
    const input = await next()
    const agent = context?.agent
    if (!agent || agent!==context.scope || (all ? !/^(group|private):[1-9][0-9]*$/.test(parse(agent.session?.id)) : parse(agent.session?.id)!==pilot)) return input
    let visible
    try {
      if (context.toolSet) {
        visible = new Set(agent.ctx.tools.definitions(agent,context.toolSet).map(t=>t.name))
      }
    } catch { /* Older hosts retain all tool guidance. */ }
    return chatPresentation(input,visible)
  })
}
