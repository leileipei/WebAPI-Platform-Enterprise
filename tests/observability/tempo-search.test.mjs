import test from 'node:test';
import assert from 'node:assert/strict';
import {matchesTempoTraceId} from '../../scripts/observability-smoke.mjs';

test('Tempo search may omit leading trace ID zeroes but cannot match another or invalid trace',()=>{
 const expected='0123456789abcdef1234567890abcdef';
 for(const id of [expected,expected.slice(1),expected.slice(1).toUpperCase()])assert.equal(matchesTempoTraceId(id,expected),true);
 assert.equal(matchesTempoTraceId('1','1'.padStart(32,'0')),true);
 for(const id of [null,undefined,1,'',expected.slice(2),'0'+expected,'g'+expected.slice(1),' '+expected.slice(1),'xyz'])
  assert.equal(matchesTempoTraceId(id,expected),false);
 assert.equal(matchesTempoTraceId('0','0'.repeat(32)),false);
});
