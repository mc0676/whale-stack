import {event} from '../../../modules/platform-core/index.mjs'
import {check} from '../../../modules/platform-core/protocol.mjs'

// Bridge-side host facade. Tools and resource references expire on scene/turn changes.
export function createHost(registry){
  const active=new Map()
  function start(input,options){
    const source=event(input)
    const {turnId,scene}=options
    check(!active.has(turnId),'turn_in_use')
    const turn=registry.begin(source,options)
    const visible=new Map()
    function directory(){
      const defs=turn.list()
      const names=new Set(defs.map(d=>d.name))
      for(const key of visible.keys())if(!names.has(key))visible.delete(key)
      return defs.map(d=>d.name)
    }
    function whale_open(names){
      const defs=turn.open(names)
      for(const d of defs)visible.set(d.name,d)
      return defs
    }
    function snapshot(){
      const names=directory()
      return {scene,platform:source.platform,channel:source.conversation.kind,
        sender:source.sender.label,content:source.content,replyTo:source.replyTo,
        directory:names,tools:[...visible.values()]}
    }
    async function call(action){
      directory()
      check(visible.has(action?.name),'not_open')
      return turn.execute(action)
    }
    function close(){
      if(active.get(turnId)!==close)return
      active.delete(turnId)
      turn.close()
      visible.clear()
    }
    active.set(turnId,close)
    return Object.freeze({snapshot,whale_open,call,close})
  }
  return Object.freeze({start,dispose(){for(const close of [...active.values()])close()}})
}
