// Send only to the single trusted owner; never accept a recipient from a webpage.
const fs = require('node:fs')
const WS = require('/root/whale-gateway/node_modules/ws')
const cfg = JSON.parse(fs.readFileSync('/root/whale-gateway/config.json','utf8'))
const link = fs.readFileSync(0,'utf8').trim()
const origin = fs.readFileSync('/opt/whale-browser/origin','utf8').trim()
if(!link.startsWith(origin+'/fish/gui/#') || !/^[\w-]{43}$/.test(link.split('#')[1])) process.exit(2)
const users=cfg.behavior.adminUsers
if(users.length!==1 || !/^\d+$/.test(String(users[0]))) process.exit(3)
const socket = new WS(cfg.upstream.url,{headers:{Authorization:'Bearer '+cfg.upstream.accessToken}})
setTimeout(()=>process.exit(4),13000).unref()
socket.on('error',()=>process.exit(5))
let pending
function call(action,params={}){
  return new Promise(resolve=>{
    const echo=require('node:crypto').randomUUID()
    pending={echo,resolve}
    socket.send(JSON.stringify({action,params,echo}))
  })
}
socket.on('message',m=>{
  const r=JSON.parse(m)
  if(pending && r.echo===pending.echo) pending.resolve(r)
})
socket.on('open',async()=>{
  const me=await call('get_login_info')
  if(String(me.data?.user_id)!==String(cfg.behavior.botQQ)) process.exit(6)
  const result=await call('send_private_msg',{user_id:Number(users[0]),message:[
    {type:'text',data:{text:'独立图形浏览器已就绪。接管期间仅你可操作，助手暂停读取。请用已登录鲸栈的浏览器打开，5 分钟内有效，请勿转发。\n'+link}}
  ]})
  process.exit(result.retcode===0 && result.data?.message_id ? 0 : 7)
})
