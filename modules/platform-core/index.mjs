import {event,resource,capability,action,check,token} from './protocol.mjs'
export {event,resource,capability,action} from './protocol.mjs'

// A registry is immutable once serving. Each turn has its own scoped resource table.
export function createRegistry(){
  const tools=new Map()
  let sealed=false
  function register(spec,handler){
    check(!sealed,'sealed')
    const def=capability(spec)
    check(typeof handler==='function'&&!tools.has(def.name),'duplicate_or_invalid')
    tools.set(def.name,{def,handler})
  }
  function begin(input,{turnId,scene,authorize}={}){
    const source=event(input)
    token(turnId)
    check(typeof authorize==='function','missing_policy')
    sealed=true
    const refs=new Map(), opened=new Set(), executed=new Set()
    const controller=new AbortController()
    const {signal}=controller
    function alive(){check(!signal.aborted,'closed')}
    function remember(value){
      alive()
      const r=resource(value), old=refs.get(r.id)
      check(!old||JSON.stringify(old)===JSON.stringify(r),'resource_conflict')
      check(old||refs.size<256,'resource_limit')
      refs.set(r.id,r)
      return r
    }
    for(const seg of source.content) if(seg.type==='resource') remember(seg.resource)
    const context=Object.freeze({source,turnId,scene,signal})
    function permitted(def,phase,request){
      if(signal.aborted||!def?.scenes.includes(scene))return false
      try{
        const granted=authorize({...context,def,phase,request})
        if(granted instanceof Promise)granted.catch(()=>{})
        return granted===true&&!signal.aborted
      }catch{return false}
    }
    function list(){
      alive()
      return [...tools.values()].filter(({def})=>permitted(def,'list')).map(({def})=>def)
    }
    function open(names){
      alive()
      check(Array.isArray(names)&&names.length>0&&names.length<=3,'invalid_batch')
      const defs=Array.from(names,n=>{
        const def=tools.get(n)?.def
        check(permitted(def,'open'),'forbidden')
        return def
      })
      for(const d of defs)opened.add(d.name)
      return defs
    }
    async function execute(input){
      alive()
      const tool=tools.get(input?.name)
      check(tool&&opened.has(input.name),'not_open')
      const {def,handler}=tool
      const request=action(input,def)
      check(!executed.has(request.id),'duplicate_action')
      check(executed.size<128,'action_limit')
      const bound={}
      for(const [k,type] of Object.entries(def.params)) if(type==='ref'){
        const r=refs.get(request.args[k])
        check(r,'unknown_resource')
        bound[k]=r
      }
      check(permitted(def,'execute',request),'forbidden')
      executed.add(request.id)
      const result=await handler(Object.freeze({...context,request,refs:Object.freeze(bound),remember}))
      alive()
      return result
    }
    function close(){
      if(signal.aborted)return
      controller.abort()
      opened.clear()
      refs.clear()
      executed.clear()
    }
    return Object.freeze({list,open,execute,close})
  }
  return Object.freeze({register,begin})
}
