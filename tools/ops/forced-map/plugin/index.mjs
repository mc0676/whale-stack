/**
 * dsh-forced-map —— 全图视野强制注入
 *
 * 每次请求都从 map.md / map-index.json 现读（动态），注进 system prompt。
 * 内容变了，下一轮就跟着变，不用重启。
 *
 * 注入顺序（order）：
 *   10 = 在人格之后、工具之前
 *   数字越大越靠后；这里取 50，让 map 排在规则之后、能力之前
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = os.homedir()
const MAP = path.join(HOME, '.dsh', 'map.md')
const INDEX = path.join(HOME, '.dsh', 'map-index.json')

export const name = 'dsh-forced-map'
export const inject = ['tools','systemPrompt']

function lookup(query,offset) {
  const words=String(query??'').trim().toLowerCase().split(/s+/).filter(Boolean).slice(0,4)
  if (!words.length || !Number.isInteger(offset) || offset<0) return ''
  const matches=[]
  let heading=''
  for (const line of readMap(true).split('\n')) {
    if (line.startsWith('## ')) { heading=line.slice(3);continue }
    const normalized=(heading+' '+line).toLowerCase()
    if (words.some(w=>normalized.includes(w))) matches.push(line)
  }
  let text=''
  for(const line of matches.slice(offset,offset+4)){
    if(Buffer.byteLength(text+line)>640)break
    text+=line+'\n'
  }
  return text.trim()
}


/** 读地图：精简版（只留「名称 —— 一句话」），限长度 */
function readMap(full=false) {
  let raw = ''
  try { raw = fs.readFileSync(MAP, 'utf8') } catch { return '' }
  // 去掉标题和说明，只留条目
  const lines = raw.split('\n').filter(l => /^- `/.test(l) || /^## /.test(l))
  // 限 120 行（约 3-4k 字），再长就砍
  if(full)return lines.filter(l=>l.length<=180 && !/(?:password|secret|token|api[_-]?key|私钥|密码|\d{6,}|https?:\/\/)/i.test(l)).join('\n')
  return lines.slice(0, 120).join('\n')
}

/** 索引摘要：按关键词提示「有这些东西」 */
function readIndexSummary() {
  try {
    const idx = JSON.parse(fs.readFileSync(INDEX, 'utf8'))
    return `索引 ${idx.length} 条（map-index.json，可按关键词查）`
  } catch { return '' }
}

export function apply(ctx,config={}) {
  const sp = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : null
  if (!sp || typeof sp.section !== 'function') {
    console.warn("[forced-map] systemPrompt 不可用")
    return
  }

  const compact=config.mode!=='legacy' && typeof ctx.tools?.register==='function'
  if(compact) {
    const dispose=ctx.tools.register({
      name:'whale_catalog',description:'按关键词查询能力名称和用途，offset按结果条数翻页。',
      parameters:{type:'object',properties:{query:{type:'string'},offset:{type:'integer'}},
        additionalProperties:false,required:['query']},
      output:{schema:{type:'object',properties:{text:{type:'string'}},additionalProperties:false},
        render:(_,value)=>[{type:'text',text:value.text}]},
      async execute({query,offset=0}) { return {text:lookup(query,offset)} }
    })
    ctx.on('dispose',()=>{if(typeof dispose==='function')dispose()})
  }
  sp.section({
    name: 'forced-map',
    order: 50,
    interpolate: false,
    text: () => {
      if(compact) {
        const names=readMap(true).split('\n').filter(l=>l.startsWith('## ')).map(l=>l.slice(3,19))
        return '能力目录 '+[...new Set(names)].slice(0,10).join('、')+'。详情查 whale_catalog。'
      }
      const map = readMap()
      const sum = readIndexSummary()
      if (!map) return ''
      return [
        '## 全图视野（每次必看）',
        '',
        '我有什么：文件、脚本、能力。不确定有没有某个东西时，先看这张表，别猜。',
        '',
        map,
        '',
        sum ? `_${sum}_` : '',
      ].filter(Boolean).join('\n')
    },
  })

  console.log("[forced-map] 已挂载")
}
