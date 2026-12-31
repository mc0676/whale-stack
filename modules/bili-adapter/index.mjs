import {createRegistry,event} from '../platform-core/index.mjs'
import {check} from '../platform-core/protocol.mjs'
import {createHost} from '../../bridge/adapters/platform-v1/host.mjs'

const allowed={
  dm:{scenes:['dm'],effects:['read']},
  browse:{scenes:['browse','watch'],effects:['read','save']},
  social:{scenes:['social'],effects:['read','publish','delete']}
}

// Only explicitly supplied service implementations can be reached. No live transport here.
export function createBiliAdapter({plugins={},services={},policy}={}){
  check(typeof policy==='function','missing_policy')
  const registry=createRegistry()
  for(const [key,install] of Object.entries(plugins)){
    const rule=Object.hasOwn(allowed,key)&&allowed[key]
    check(rule&&typeof install==='function','bad_plugin')
    install({register(def,fn){
      check(def.name.startsWith('bili.'+key+'_') && rule.effects.includes(def.effect)
        && def.scenes.every(s=>rule.scenes.includes(s)),'plugin_boundary')
      registry.register(def,fn)
    },service:services[key]})
  }
  const host=createHost(registry)
  function start(input,{turnId,scene}){
    const source=event(input)
    check(source.platform==='bili'&&Object.values(allowed).some(rule=>rule.scenes.includes(scene)),'wrong_platform_or_scene')
    return host.start(source,{turnId,scene,authorize(ctx){
      // Public actions remain disabled until their policy and receipts are reviewed.
      if(ctx.def.effect!=='read')return false
      return policy(ctx)===true
    }})
  }
  return Object.freeze({start,dispose:host.dispose})
}
