import { Buffer } from 'node:buffer'

export function check(ok, code='invalid') {
  if (!ok) throw Object.assign(new Error(code), {code})
}
export function fields(value, keys) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(k => keys.includes(k)), 'invalid_fields')
}
export function token(value) {
  check(typeof value==='string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(value), 'invalid_id')
  return value
}
function label(value) {
  check(typeof value==='string' && value.length<=120 && !/[\u0000-\u001f\u007f]/.test(value),'invalid_label')
  return value
}
function name(value) {
  check(typeof value==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value),'invalid_name')
  return value
}
function header(input) {
  check(input.version===1,'unsupported_version')
  return {version:1,platform:name(input.platform),id:token(input.id)}
}
export function resource(input) {
  fields(input,['version','id','platform','kind','label'])
  const r=header(input)
  return Object.freeze({...r,kind:name(input.kind),label:label(input.label??'')})
}
export function event(input) {
  fields(input,['version','id','platform','type','conversation','sender','at','content','replyTo'])
  const h=header(input)
  check(['message.received','message.recalled','content.available','session.started'].includes(input.type),'invalid_type')
  check(Number.isSafeInteger(input.at)&&input.at>0,'invalid_time')
  fields(input.conversation,['id','kind'])
  fields(input.sender,['id','label'])
  const conversation=Object.freeze({id:token(input.conversation.id),kind:name(input.conversation.kind)})
  const sender=Object.freeze({id:token(input.sender.id),label:label(input.sender.label??'')})
  check(Array.isArray(input.content)&&input.content.length<=64,'invalid_content')
  const content=Object.freeze(Array.from(input.content,x=>{
    if(x?.type==='text'){
      fields(x,['type','text'])
      check(typeof x.text==='string'&&x.text.length<=65536,'invalid_text')
      return Object.freeze({type:'text',text:x.text})
    }
    if(x?.type==='mention'){
      fields(x,['type','id'])
      return Object.freeze({type:'mention',id:token(x.id)})
    }
    check(x?.type==='resource','invalid_segment')
    fields(x,['type','resource'])
    return Object.freeze({type:'resource',resource:resource(x.resource)})
  }))
  check(input.type!=='message.received'||content.length>0,'empty_message')
  const out={...h,type:input.type,at:input.at,conversation,sender,content}
  if(input.replyTo!==undefined) out.replyTo=token(input.replyTo)
  check(Buffer.byteLength(JSON.stringify(out))<=65536,'event_too_large')
  return Object.freeze(out)
}

// Capabilities are registered by local code. Arguments are scalars, never routing fields.
const reserved=new Set(['target','recipient','chatId','conversation','sessionId','account','sender','platform','owner','token','scope','__proto__','constructor','prototype'])
export function capability(input) {
  fields(input,['name','description','scenes','effect','params'])
  check(typeof input.name==='string'&&/^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,47}$/.test(input.name),'invalid_tool')
  check(['read','save','reply','publish','delete'].includes(input.effect),'invalid_effect')
  check(Array.isArray(input.scenes)&&input.scenes.length>0&&input.scenes.length<=16,'invalid_scene')
  const params={}
  fields(input.params??{},Object.keys(input.params??{}))
  for(const [key,type] of Object.entries(input.params??{})){
    check(/^[a-z][a-zA-Z0-9]{0,31}$/.test(key)&&!reserved.has(key),'invalid_param')
    check(['text','int','bool','ref'].includes(type),'invalid_param')
    params[key]=type
  }
  return Object.freeze({name:input.name,description:label(input.description),effect:input.effect,
    scenes:Object.freeze(Array.from(input.scenes,name)),params:Object.freeze(params)})
}
export function action(input,def) {
  fields(input,['version','id','name','args'])
  check(input.version===1&&input.name===def.name,'invalid_action')
  const args={}
  fields(input.args,Object.keys(def.params))
  for(const [k,type] of Object.entries(def.params)){
    check(Object.hasOwn(input.args,k),'missing_param')
    const v=input.args[k]
    if(type==='ref') token(v)
    if(type==='int') check(Number.isSafeInteger(v)&&v>=0,'invalid_integer')
    if(type==='bool') check(typeof v==='boolean','invalid_boolean')
    if(type==='text') check(typeof v==='string'&&v.trim()&&v.length<=8192,'invalid_text')
    args[k]=v
  }
  check(Buffer.byteLength(JSON.stringify(args))<=16384,'args_too_large')
  return Object.freeze({version:1,id:token(input.id),name:def.name,args:Object.freeze(args)})
}
