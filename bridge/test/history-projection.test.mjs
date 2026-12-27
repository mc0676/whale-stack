import test from 'node:test';
import assert from 'node:assert/strict';
import { historyExcerpt, projectHistory, snapshotProjection } from '../adapters/dsh-bridge-context/history-projection.mjs';

test('short, failed and unfinished outputs pass through; Unicode stays intact',()=>{
  assert.equal(historyExcerpt('x'.repeat(2048)),null);
  for (const status of ['pending','running','failed','error','排队中','超时']) {
    assert.equal(historyExcerpt(status+'\n'+'0'.repeat(4000)),null);
  }
  const result=historyExcerpt('🐟'.repeat(500)+'\nexit code: 0\n'+'🐟'.repeat(500));
  assert.ok(result.includes('exit code: 0'));
  assert.ok(result.isWellFormed());
  assert.ok(Buffer.byteLength(result)<1024);
});

test('one-shot snapshot restores prototype before reading and leaves other sessions alone',()=>{
  const p=snapshotProjection();
  class Host {
    constructor(id){this.id=id}
    deriveMessages(){assert.equal(Object.hasOwn(this,'deriveMessages'),false);return Object.freeze([])}
  }
  const s=new Host('a'),other=new Host('b');
  const controller=new AbortController();
  p.arm(s,controller.signal,false);
  assert.equal(other.deriveMessages,Host.prototype.deriveMessages);
  assert.notEqual(s.deriveMessages,Host.prototype.deriveMessages);
  assert.deepEqual(s.deriveMessages(),[]);
  assert.equal(s.deriveMessages,Host.prototype.deriveMessages);
  p.arm(s,controller.signal,false);
  controller.abort();
  assert.equal(s.deriveMessages,Host.prototype.deriveMessages);
  p.arm(s,controller.signal,false);
  assert.equal(s.deriveMessages,Host.prototype.deriveMessages);
  p.arm(s,undefined,false);
  p.dispose();
  assert.equal(s.deriveMessages,Host.prototype.deriveMessages);
});

test('foreign overrides, frozen sessions and missing history are not modified',()=>{
  const p=snapshotProjection();
  for(const host of [{id:'a',deriveMessages:()=>[]},Object.freeze({id:'b',deriveMessages:()=>[]})]){
    const original=host.deriveMessages;
    p.arm(host);
    assert.equal(host.deriveMessages,original);
  }
  for(const messages of [undefined,null,[],Object.freeze([])])
    assert.equal(projectHistory(messages).messages,messages);
  p.dispose();
});
