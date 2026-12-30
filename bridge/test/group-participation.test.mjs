import {test} from 'node:test';
import assert from 'node:assert/strict';
import {composeTurn,groupSilenceStreak} from '../src/turn-context.mjs';

const now=100000000, chat='group:a';
const silent=(i,extra={})=>({chat,reason:'attention',ended:true,status:'主动沉默',at:now-100+i,...extra});
const streak=(rows,id=chat,reason='attention')=>groupSilenceStreak(rows.values(),id,reason,now);
function compose(count,reason='attention',relation={targets:[]},maxBytes=4800,id=chat){
  return composeTurn({chatId:id,groupSilenceStreak:count,annotations:{triggerReason:reason,meta:{relation}}},
    {current:{user_id:'11111',seq:10},botQQ:'22222',maxBytes,quote:relation.reply?{text:'X'.repeat(500),author:'33333'}:null});
}

test('only completed same-group optional silence counts, including after reload',()=>{
  const rows=[silent(0),silent(1,{reason:'random_poke'}),silent(2,{reason:'wake_gate'}),
    silent(3,{chat:'group:b'}),silent(4,{reason:'at'}),silent(5,{ended:false}),
    silent(6,{at:now-86400000}),silent(7,{replies:['x']}),
    ...['等待超时','已被后续消息接替','请求失败','已取消','发送失败'].map(status=>silent(8,{status}))];
  assert.equal(streak(JSON.parse(JSON.stringify(rows))),3);
  assert.equal(streak(rows,'group:b'),1);
  assert.equal(streak(rows,chat,'at'),0);
  assert.equal(streak(rows,'private:a'),0);
});
test('any confirmed reply resets at receipt time even with unordered rows',()=>{
  const direct=silent(1,{reason:'at',status:'已回复',confirmedAt:now-50});
  assert.equal(streak([silent(20),direct,silent(30)]),0);
  assert.equal(streak([silent(60),direct,silent(20)]),1);
});
test('3/5/7 steps stay discretionary and do not add history or reveal counts',()=>{
  for(const [n,level] of [[0,0],[2,0],[3,1],[4,1],[5,2],[6,2],[7,3],[99,3]]){
    const s=compose(n);
    assert.equal(s.diagnostics.participation.level,level);
    assert.match(s.annotationText,/想不想说由你决定/);
    assert.doesNotMatch(s.annotationText,/必须|一定回复|连续沉默|次数/);
    assert.equal(s.deltaText,'');
  }
  assert.match(compose(5,'random_poke').annotationText,/接个梗/);
  assert.match(compose(5).annotationText,/自己的看法/);
});
test('private, directed, quoted and tight-budget cases preserve normal instructions',()=>{
  for(const s of [compose(8,'at',{targets:['22222']}),compose(8,'private',{targets:[]},4800,'private:a'),
    compose(8,'attention',{targets:['33333']}),compose(8,'attention',{targets:[],reply:'r'},256)]){
    assert.doesNotMatch(s.annotationText,/主动加入/);
  }
  assert.match(compose(8,'at',{targets:['22222']}).annotationText,/可见回复/);
  assert.equal(compose(8,'attention',{targets:[],reply:'r'},256).direct,compose(0,'attention',{targets:[],reply:'r'},256).direct);
  const short=compose(9,'random_poke',{targets:[]},256);
  assert.equal(short.diagnostics.overBudget,false);
  assert.equal(short.diagnostics.participation.skip,'budget');
});
