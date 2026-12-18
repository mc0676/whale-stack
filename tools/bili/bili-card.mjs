#!/usr/bin/env node
/**
 * B站 卡片发送 —— 把视频链接发成 QQ 原生的小程序卡片。
 *
 * 为什么这么做（2026-11-28 摸清楚的）：
 *   卡片里有个 token 是腾讯服务端签的，自己拼 com.tencent.structmsg 的 json
 *   只能把 token 留空，QQ 一看没签名就回「发送者版本过低」。SnowLuma 的
 *   share 段也是同一个毛病，转出来还是裸 json。照服务端那种格式抄一遍同样不行。
 *   唯一能过的是先让协议端换一张：调 get_mini_app_ark，参数 type=bili，
 *   它拿标题/简介/封面/跳转去腾讯换回一张签好名的小程序卡片（带 token、
 *   指向哔哩哔哩小程序的 view id、正经跳转 url），再把这张卡片原样当
 *   OneBot 的 json 段发出去。封面地址必须是 B站 图床的真实图，填假的就没图。
 *
 * 用法：
 *   node bili-card.mjs <BV号|视频链接|b23短链> [--private <QQ>] [--group <群号>]
 *   不指定目标就用 --private 环境变量 ONEBOT_PRIVATE_QQ（默认 88888888 占位）。
 *   --dry 只打印卡片结构，不发送。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const ONEBOT = process.env.ONEBOT_HTTP || 'http://127.0.0.1:3000'
const TOKEN = process.env.ONEBOT_TOKEN || ''
const CRED_PATH = process.env.BILI_CRED_PATH || path.join(os.homedir(), '.bili-ai', 'credentials.json')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function parseArgs(argv) {
  const out = { target: '', private: process.env.ONEBOT_PRIVATE_QQ || '88888888', group: '', dry: false, text: '' }
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--private') out.private = argv[++i]
    else if (a === '--group') out.group = argv[++i]
    else if (a === '--dry') out.dry = true
    else if (a === '--text') out.text = argv[++i]
    else rest.push(a)
  }
  out.target = rest[0] || ''
  return out
}

function biliCookie() {
  try {
    const c = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'))
    return `SESSDATA=${c.sessdata}; bili_jct=${c.bili_jct}; buvid3=${c.buvid3}`
  } catch {
    return ''
  }
}

async function resolveBvid(input) {
  const raw = String(input || '').trim()
  const bv = raw.match(/BV[0-9A-Za-z]{10}/)
  if (bv) return bv[0]
  const av = raw.match(/av(\d+)/i)
  if (av) return 'av' + av[1]
  const short = raw.match(/https?:\/\/b23\.tv\/[0-9A-Za-z]+/)
  if (!short) throw new Error('认不出这个链接：' + raw)
  const r = await fetch(short[0], { redirect: 'manual', headers: { 'user-agent': UA } })
  const loc = r.headers.get('location') || ''
  const m = loc.match(/BV[0-9A-Za-z]{10}/)
  if (!m) throw new Error('短链没跳到位：' + loc)
  return m[0]
}

function fmtDur(sec) {
  const s = Number(sec) || 0
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  return h > 0 ? `${h}小时${m}分` : `${m}分${ss}秒`
}

function fmtCount(n) {
  const v = Number(n) || 0
  if (v >= 1e8) return (v / 1e8).toFixed(1).replace(/\.0$/, '') + '亿'
  if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万'
  return String(v)
}

async function fetchVideo(bvid) {
  const url = bvid.startsWith('av')
    ? `https://api.bilibili.com/x/web-interface/view?aid=${bvid.slice(2)}`
    : `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`
  const r = await fetch(url, {
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: biliCookie() },
  })
  const j = await r.json()
  if (j.code !== 0) throw new Error(`B站接口回 ${j.code}：${j.message || ''}（cookie 过期了？）`)
  return j.data
}

async function onebot(action, params) {
  const r = await fetch(`${ONEBOT}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(params),
  })
  const j = await r.json()
  if (j.status !== 'ok') throw new Error(`${action} 失败：${j.wording || j.retcode}`)
  return j.data
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.target) {
    console.error('用法: node bili-card.mjs <BV号|链接|b23短链> [--private QQ] [--group 群号] [--dry]')
    process.exit(1)
  }
  const bvid = await resolveBvid(args.target)
  const v = await fetchVideo(bvid)
  const title = '哔哩哔哩 · ' + v.title
  const desc = `${v.owner?.name || ''} · ${fmtDur(v.duration)} · ${fmtCount(v.stat?.view)}播放`
  const pic = `https://${String(v.pic).replace(/^https?:\/\//, '')}`
  const jump = `https://www.bilibili.com/video/${v.bvid}${v.pages?.length > 1 ? '?p=1' : ''}`

  const arkResp = await onebot('get_mini_app_ark', { type: 'bili', title, desc, picUrl: pic, jumpUrl: jump })
  const card = arkResp?.data ?? arkResp
  if (!card || !card.app) throw new Error('协议端没返回卡片结构：' + JSON.stringify(arkResp).slice(0, 200))

  const segments = [{ type: 'json', data: { data: JSON.stringify(card) } }]
  if (args.text) segments.unshift({ type: 'text', data: { text: args.text } })

  if (args.dry) {
    console.log(JSON.stringify({ bvid, title, desc, pic, jump, card }, null, 2))
    return
  }
  const data = args.group
    ? await onebot('send_group_msg', { group_id: Number(args.group), message: segments })
    : await onebot('send_private_msg', { user_id: Number(args.private), message: segments })
  console.log(`已发送《${v.title}》 → ${args.group ? 'group:' + args.group : 'private:' + args.private}（message_id=${data?.message_id}）`)
}

main().catch((e) => {
  console.error('失败：' + (e instanceof Error ? e.message : String(e)))
  process.exit(1)
})
