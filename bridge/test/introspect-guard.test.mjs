import test from 'node:test';
import assert from 'node:assert/strict';
import {stripIntrospect} from '../src/bridge.mjs';
const part=text=>({type:'text',data:{text}});
const block='<内省>PRIVATE</内省>';
test('introspection markup: exhaustive segment boundaries, including empty blocks',()=>{
  for (let i=0;i<=block.length;i++) {
    const result=stripIntrospect([part('A'+block.slice(0,i)),part(block.slice(i)+'B')]);
    assert.equal(result.message.map(s=>s.data.text).join(''),'AB');
    assert.equal(result.introspect,'PRIVATE');
  }
  assert.equal(stripIntrospect('<内省></内省>').message,'');
  assert.equal(stripIntrospect(block+block).message,'');
});
test('missing close, orphan close, nested and invalid markers fail closed',()=>{
  for (const s of ['A<内省>PRIVATE','A＜内省＞PRIVATE','A<内省 PRIVATE','PRIVATE</内省>A',
      'A<内省>'+block+'PRIVATE','A<内省>PRIVATE</内省>']) {
    assert.equal(stripIntrospect(s).message,'A');
  }
  const media={type:'image',data:{}};
  assert.deepEqual(stripIntrospect([media,part('A<内'),part('省>PRIVATE'),media]).message,[media,part('A')]);
  const normal=[media,part('A')];
  assert.equal(stripIntrospect(normal).message,normal);
});
