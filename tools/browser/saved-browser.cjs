// Private stdio only. The desktop service arbitrates input with the human viewer.
const { chromium } = require('playwright-core')
const readline = require('node:readline')
const origin = 'https://haiguitang.net'
const allowed = new Set([origin, 'https://public.turtlenoir.com', 'https://challenges.cloudflare.com'])
let context, page, refs = new Map(), next = 1
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const onSite = () => page && new URL(page.url()).origin === origin && context.pages().length === 1
const selector = 'button,a[href],input:not([type=hidden]),textarea,[role=button],[role=tab],div.cursor-pointer,h2,iframe'

// Never include entered values, passwords or the contents of a challenge frame.
function describe(nodes) {
  return nodes.map((n, index) => {
    const box = n.getBoundingClientRect()
    if (!box.width || !box.height || !n.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
        n.closest('[aria-hidden=true]')) return null
    const type = n.matches('input,textarea') ? 'textbox' : n.matches('a') ? 'link' :
      n.matches('iframe') ? 'iframe' : n.matches('h2') ? 'heading' : 'button'
    if (n.matches('div.cursor-pointer') && n.querySelector('button,input,textarea,a[href]')) return null
    const label = (n.getAttribute('aria-label') || n.innerText || n.title || n.placeholder || '')
      .trim().replace(/\s+/g, ' ').slice(0, 85)
    return {index,type,label,disabled:!!n.disabled,kind:n.getAttribute('type')||''}
  }).filter(Boolean)
}

async function scan() {
  if (!onSite()) throw Error()
  const all = page.locator(selector)
  const rows = await all.evaluateAll(describe)
  const start = rows.findLastIndex(r => r.type === 'heading' && /^(欢迎回来|创建你的账户)$/.test(r.label))
  const shown = start < 0 ? rows : rows.slice(start && rows[start-1].label === '关闭' ? start-1 : start)
  const controls = shown.map(r => ({...r, el:all.nth(r.index)}))
  return controls
}

async function snapshot() {
  const controls = await scan()
  refs.clear()
  const lines = controls.map(c => {
    const ref = 'e'+next++
    refs.set('@'+ref,c)
    return c.type+' '+JSON.stringify(c.label)+' ['+(c.disabled?'disabled, ':'')+'ref='+ref+']'
  })
  const text = lines.join('\n')
  const result = {untrusted_elements:text.length<=4000 ? text :
    text.slice(0,2700).split('\n').slice(0,-1).join('\n')+'\n…\n'+text.slice(-1250).split('\n').slice(1).join('\n')}
  if (controls.some(c=>c.label==='去登录')) result.existing_account='use 去登录 then 使用邮箱验证码登录'
  if (controls.some(c=>c.label==='退出登录')) result.account='signed_in'
  else if (controls.some(c=>/^登录\s*\/\s*注册$/.test(c.label))) result.account='login_available'
  else if (await page.evaluate(accountMenu)) result.account='account_menu_visible'
  if (controls.some(c=>c.label==='发送验证码' && c.disabled)) {
    result.verification='send_disabled'
    if (controls.some(c=>c.type==='iframe' || c.label.includes('重试')))
      result.verification='if verification required, handoff this session; do not switch to Google or password'
  }
  return result
}

function accountMenu() {
  const items = [...document.querySelectorAll('div.cursor-pointer')].filter(n=>{
    const r=n.getBoundingClientRect()
    return r.top>=0 && r.top<70 && r.left>innerWidth*.65 && r.width>0 &&
      n.checkVisibility({opacityProperty:true,visibilityProperty:true})
  })
  return items.length>=2 && ![...document.querySelectorAll('button')].some(n=>
    n.getBoundingClientRect().width && /^登录\s*\/\s*注册$/.test(n.innerText.trim()))
}

async function checked(ref) {
  const saved = refs.get(ref)
  if (!saved || saved.disabled || !onSite()) throw Error()
  const matches = (await scan()).filter(c=>c.type===saved.type && c.label===saved.label &&
    c.kind===saved.kind && !c.disabled)
  const locator = matches.length===1 && saved.label ? matches[0].el : saved.el
  const handle = await locator.elementHandle({timeout:1500})
  const [current] = await page.evaluate(describe,[handle])
  if (!current || current.type !== saved.type || current.label !== saved.label || current.kind !== saved.kind) throw Error()
  return handle
}

async function mail(op,code) {
  const controls=await scan()
  const has=label=>controls.some(c=>c.label===label)
  const login=has('欢迎回来') && has('使用邮箱验证码登录') && has('登录')
  const signup=has('创建你的账户') && has('注册并登录')
  const fields=controls.filter(c=>c.type==='textbox')
  if ((!login && !signup) || !has('发送验证码') || fields.length!==2) return {mail:'unknown_form'}
  const [email,otp]=fields
  if (login ? !(await otp.el.evaluate(n=>n.autocomplete==='one-time-code' && n.maxLength===6 && n.inputMode==='numeric')) :
      email.kind!=='email') return {mail:'unknown_form'}
  if (op==='mail_check') return {mail:'ready'}
  if (op==='mail_prepare') {
    const ref=c=>{const key='@e'+next++;refs.set(key,c);return key}
    const send=controls.find(c=>c.label==='发送验证码' && !c.disabled)
    return {mail:'ready',form:login?'login':'registration',field:ref(email),send_button:send?ref(send):null}
  }
  if (!/^\d{6}$/.test(code)) return {mail:'invalid'}
  const field=await otp.el.elementHandle()
  if (!onSite()) return {mail:'wrong_site'}
  await field.fill(code)
  return {mail:await field.inputValue()===code?'filled':'fill_failed'}
}

async function act([op,arg,value]) {
  if (op==='open' && !page) {
    if(new URL(arg).origin!==origin)throw Error()
    page=context.pages()[0] || await context.newPage()
    await page.goto(arg,{waitUntil:'domcontentloaded',timeout:15000})
    await page.getByRole('button',{name:'大厅',exact:true}).first().waitFor({timeout:4500}).catch(()=>{})
    await page.waitForFunction(accountMenu,null,{timeout:3500}).catch(()=>{})
  }
  if (!onSite()) return {error:'site_window_required'}
  if (['mail_prepare','mail_check','mail_fill'].includes(op)) return mail(op,arg)
  if (op==='read') return {untrusted_text:(await page.locator('body').innerText()).slice(0,3600)}
  if (op==='shot') {
    if (await page.locator('input[type=password]:visible,input[autocomplete=one-time-code]:visible').count())
      return {error:'sensitive_page'}
    const target=!arg?page:arg.startsWith('@')?await checked(arg):
      /^(?:h[1-6]|article|main|[.#][A-Za-z][\w-]{0,60})$/.test(arg)?page.locator(arg):null
    if (!target) return {error:'invalid_ref'}
    const data=await target.screenshot({type:'png'})
    return data.length<=2500000?{png:data.toString('base64')}:{error:'capture_too_large'}
  }
  if (op==='click'||op==='fill') {
    const el=await checked(arg)
    if (op==='fill') {
      if (typeof value!=='string'||value.length>160||refs.get(arg).kind==='password') return {error:'invalid_value'}
      await el.fill(value)
    } else await el.click({timeout:3000})
  } else if (op==='scroll' && ['up','down'].includes(arg)) await page.mouse.wheel(0,arg==='up'?-540:540)
  else if (op==='enter') await page.keyboard.press('Enter')
  else if (!['open','snapshot'].includes(op)) return {error:'unknown_action'}
  if (op!=='snapshot') await sleep(550)
  return snapshot()
}

async function main() {
  context=await chromium.launchPersistentContext('/var/lib/whale-gui/profile',{
    executablePath:'/opt/whale-gui/chrome/chrome',headless:false,chromiumSandbox:true,
    viewport:null,acceptDownloads:false,serviceWorkers:'block',args:['--disable-sync','--kiosk'],timeout:14000
  })
  context.setDefaultTimeout(4000)
  await context.route('**/*',route=>{
    const req=route.request(), u=new URL(req.url())
    if (!allowed.has(u.origin) || (req.isNavigationRequest() && !req.frame().parentFrame() && u.origin!==origin))
      return route.abort()
    return route.continue()
  })
  await context.routeWebSocket('**/*',ws=>{
    if (new URL(ws.url()).origin==='wss://haiguitang.net') ws.connectToServer()
    else ws.close()
  })
  process.on('SIGTERM',()=>context.close().finally(()=>process.exit()))
  context.on('close',()=>process.exit())
  for await(const line of readline.createInterface({input:process.stdin})) {
    let out
    try { out=await act(JSON.parse(line)) }
    catch { out={error:'action_failed_refresh_snapshot'} }
    process.stdout.write(JSON.stringify(out)+'\n')
  }
  await context.close()
}
main().catch(()=>process.exit(1))
