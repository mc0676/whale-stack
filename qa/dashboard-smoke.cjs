// Run with Node and a locally installed playwright-core. No live server or external requests.
const { chromium } = require(process.env.WHALE_PLAYWRIGHT_CORE || 'playwright-core');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

async function check(page, name) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  const dir = path.resolve(__dirname, '..', 'modules', name);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = path.resolve(dir, '.' + url.pathname);
    if (url.origin !== 'http://offline.test' || !file.startsWith(dir + path.sep) ||
        !/\.(mjs|html)$/.test(file) || !fs.existsSync(file)) return route.abort();
    return route.fulfill({ path: file, contentType: file.endsWith('.mjs')
      ? 'text/javascript' : 'text/html; charset=utf-8' });
  });
  page.setDefaultTimeout(5000);
  await page.goto('http://offline.test/demo.html');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    if (name === 'health-dashboard') {
      const root = page.locator('.whd-root');
      for (const label of ['费用统计', '工具统计', '运行健康']) {
        await root.locator('button').filter({ hasText: label }).first().click();
        assert.ok((await root.locator('[aria-selected=true]').first().innerText()).includes(label));
      }
    } else {
      const root = page.locator('.wmg-root');
      const click = label => root.getByText(label, { exact: true }).first().click();
      if (width < 500) await click('节点列表');
      const search = root.locator('input[aria-label="搜索记忆节点"]');
      await search.fill('ZZZ_FAKE_NO_NODE');
      await click('重置');
      assert.equal(await search.inputValue(), '');
      if (width < 500) await click('星图');
      await root.locator('button[aria-label="放大星图"]').click();
      assert.ok(await root.locator('canvas').first().isVisible());
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.deepEqual(errors, []);
    console.log(name, width, 'passed');
  }
}

async function studio(page) {
  const {studioPage, galaxySnapshot, healthSnapshot}=await import('../bridge/src/operator-panels.mjs');
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(3500);
  const health=healthSnapshot({storage:{db:{prepare:()=>({all:()=>[]})}}});
  const demoId='turn_abcd12345678';
  const demo={...health,history:true,coverage:[],turns:[{id:demoId,channel:'group',status:'已回复',
    at:health.to-9000,endedAt:health.to-1000,replyCount:1,requests:[],
    audit:{expected:2,matched:1,noResult:1,resultOnly:0,notObserved:1}}],
    tools:[{id:'call_12345',turnId:demoId,name:'read',state:'ok',startedAt:health.to-8000,finishedAt:health.to-5000}]};
  const galaxy=galaxySnapshot({entries:[{kind:'event',active:true,people:['1']}],total:1});
  let lastDays=null;
  let blocked=false;
  let delay=null;
  await page.route('**/*',async route=>{
    const r=route.request(), url=new URL(r.url());
    if(url.origin!=='http://offline.test')return route.abort();
    const path=url.pathname.slice('/bridge/'.length);
    if(path==='console'||path==='galaxy')return route.fulfill({contentType:'text/html; charset=utf-8',body:studioPage(path==='galaxy'),
      headers:{'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:"}});
    if(path==='operator/panels'){
      const {view,chatId,days}=r.postDataJSON();
      if(view==='health')lastDays=days;
      if(r.headers()['x-whale-operator']!=='1'||r.headers().authorization!=='Bearer mock')errors.push('missing auth');
      if(view==='galaxy'&&chatId!=='group:1')errors.push('wrong scope');
      if(delay&&view==='galaxy')await delay;
      return blocked?route.fulfill({status:403,body:''}):route.fulfill({json:view==='health'?(days?demo:health):galaxy});
    }
    if(path.startsWith('avatar'))return route.abort();
    const fixtures={
      'debug/targets':{groups:[{type:'group',id:'1',name:'G'}],privates:[]},
      studio:{items:[],messages:[],dims:[],series:[],windows:[],rules:{rate:0,cooldownMs:0}},
      status:{upstream:{},downstream:{}}
    };
    return route.fulfill({json:fixtures[path]||{}});
  });
  await page.goto('http://offline.test/bridge/console?access_token=mock');
  await page.locator('#targets button').first().waitFor();
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:860});
    for(const [name,selector] of [['health','.whd-root'],['galaxy','.wmg-root']]){
      await page.locator('#nav [data-page='+name+']').click();
      await page.locator(selector).waitFor();
      if(name==='galaxy'){
        assert.equal(new URL(page.url()).pathname,'/bridge/galaxy');
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0);
        await page.getByText('返回首页',{exact:true}).click();
        await page.locator('#targets button').first().waitFor({state:'attached'});
        await page.locator('#nav [data-page=health]').waitFor();
        continue;
      }
      await page.locator('#closePanelModal').click();
      await page.locator(selector).waitFor({state:'detached'});
    }
    await page.locator('#nav [data-page=guide]').click();
    const search=page.getByRole('searchbox',{name:'搜索功能或指令'});
    await search.fill('鲸 通话');
    await page.getByText('6  相机、语音和连续通话',{exact:true}).waitFor();
    await search.fill('运行健康');
    await page.getByRole('link',{name:'运行健康',exact:true}).click();
    await page.locator('.whd-root').waitFor();
    for(const days of [7,30,0,1]){
      await page.getByLabel('统计范围',{exact:false}).selectOption(String(days));
      await page.locator('.whd-root').waitFor();
      assert.equal(lastDays,days);
      if(days){
        await page.getByText(/工具追踪完整率.*50.0%/).waitFor();
        await page.getByLabel('选择回合').selectOption(demoId);
        await page.getByText(/工具占用 3 秒/).waitFor();
        await page.locator('[data-turn-timeline]').first().click();
        await page.getByText(/末次调用后/).waitFor();
      }
    }
    await page.locator('#closePanelModal').click();
    console.log('studio',width,'passed');
  }
  let release;
  delay=new Promise(resolve=>{release=resolve});
  const pending=page.waitForRequest(r=>r.url().endsWith('/operator/panels'));
  await page.locator('#nav [data-page=galaxy]').click();
  await pending;
  await page.getByText('返回首页',{exact:true}).click();
  await page.locator('#targets button').first().waitFor({state:'attached'});
  await page.locator('#nav [data-page=health]').click();
  await page.locator('.whd-root').waitFor();
  release();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.wmg-root').count(),0);
  assert.equal(await page.locator('.whd-root').count(),1);
  await page.locator('#closePanelModal').click();
  blocked=true;
  await page.locator('#nav [data-page=health]').click();
  await page.getByText('请登录控制台后重试，或检查操作员权限。').waitFor();
  assert.equal(await page.locator('.whd-root,.wmg-root').count(),0);
  assert.deepEqual(errors,[]);
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.WHALE_BROWSER_EXE || undefined });
  try {
    for (const name of ['memory-galaxy', 'health-dashboard']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, serviceWorkers: 'block' });
      await check(page, name);
      await page.close();
    }
    await studio(await browser.newPage({serviceWorkers:'block'}));
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
