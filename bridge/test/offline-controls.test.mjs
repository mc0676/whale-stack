import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {archive, readArchive} from '../src/private-replay.mjs'
import {CapabilityRoutes} from '../src/capability-routes.mjs'
import {readBudget} from '../src/budget-view.mjs'

function temporary(t,...keys){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-controls-'))
  for(const key of keys){
    const old=process.env[key]
    delete process.env[key]
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  }
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}

test('replay is opt-in, isolates keys, and redacts credential fields',t=>{
  const root=temporary(t,'WHALE_PRIVATE_REPLAY')
  assert.equal(readArchive('a',1).enabled,false)
  process.env.WHALE_PRIVATE_REPLAY=root
  archive('a',1,{type:'prepare',password:'sentinel-value'})
  const events=readArchive('a',1).events
  assert.equal(events.length,1)
  assert.ok(!JSON.stringify(events).includes('sentinel-value'))
  assert.equal(readArchive('b',1).events.length,0)
  assert.equal(readArchive('a',2).events.length,0)
})

test('automatic routing requires catalog membership and expires per chat',()=>{
  const catalog=['general','media','bili'].map(model=>({provider:'test',model}))
  const [general,media,bili]=catalog
  assert.equal(new CapabilityRoutes().choose('a',catalog,0),null)
  const routes=new CapabilityRoutes({enabled:true,general,media,bili})
  routes.turns.set('a',{kind:'media',now:1})
  assert.equal(routes.choose('a',[general],1),null)
  assert.equal(routes.choose('a',catalog,1).model,'media')
  assert.equal(routes.choose('b',catalog,1).model,'general')
  assert.equal(routes.choose('bili-owner',catalog,1).model,'bili')
  assert.equal(routes.choose('a',catalog,300001).model,'general')
})

test('budget view separates local days and pending charges without writing',t=>{
  const root=temporary(t,'WHALE_BUDGET_DB','WHALE_BUDGET_POLICY')
  assert.equal(readBudget().state,'not-configured')
  const file=path.join(root,'ledger.db')
  process.env.WHALE_BUDGET_DB=file
  assert.equal(readBudget().state,'unknown')
  assert.equal(fs.existsSync(file),false)
  const db=new DatabaseSync(file)
  db.exec("CREATE TABLE model_usage(day,origin,input,output,total,micro_cny,settled); INSERT INTO model_usage VALUES (-6,'chat',1,1,2,1,1),(0,'chat',1,2,3,3,1),(1,'chat',2,3,5,4,0),(1,'chat',3,4,7,5,1)")
  db.close()
  const midnight=16*3600000
  assert.equal(readBudget(midnight-1).entries[0].charge,3)
  const view=readBudget(midnight)
  assert.equal(view.entries[0].charge,9)
  assert.equal(view.entries[0].reserved,4)
  assert.equal(view.entries[0].pending,1)
  assert.equal(view.trend.length,2)
  assert.equal(view.trend[1].tokens,12)
})
