import test from 'node:test';import assert from 'node:assert/strict';import {loginProtectionMessage,loginRetryAfterSeconds} from '../src/auth/login-protection.mjs';
test('retryAfterAcceptsOnlyBoundedIntegerSeconds',()=>{for(const input of ['-1','0','3601','1.5','1e2','<script>','Mon, 01 Jan',' 2 '])assert.equal(loginRetryAfterSeconds(input),undefined);assert.equal(loginRetryAfterSeconds('30'),30);assert.equal(loginRetryAfterSeconds('3600'),3600);});
test('loginProtectionUsesFixedMessagesWithoutAutoResubmission',()=>{assert.equal(loginProtectionMessage('login_rate_limited',30),'登录尝试过于频繁，请在 30 秒后重试。');assert.equal(loginProtectionMessage('login_rate_limited'),'登录尝试过于频繁，请稍后重试。');assert.equal(loginProtectionMessage('login_protection_unavailable'),'登录保护暂不可用，请稍后重试。');assert.equal(loginProtectionMessage('authentication_audit_unavailable'),'登录保护暂不可用，请稍后重试。');assert.equal(loginProtectionMessage('invalid_credentials'),undefined);});

test('only rejected credentials count, separately for exact submitted names and this page',async()=>{
 const {createLoginFailureCounter}=await import('../src/auth/login-protection.mjs');
 const count=createLoginFailureCounter();
 const denied={status:401,code:'invalid_credentials'};
 assert.equal(count('alice',denied),1);
 assert.equal(count('alice',{status:429,code:'login_rate_limited'}),undefined);
 assert.equal(count('alice',{status:503,code:'invalid_credentials'}),undefined);
 assert.equal(count('alice',{status:401,code:'session_expired'}),undefined);
 assert.equal(count('Alice',denied),1);
 assert.equal(count('alice',denied),2);
 assert.equal(createLoginFailureCounter()('alice',denied),1);
});
