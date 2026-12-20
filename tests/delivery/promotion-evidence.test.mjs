import test from 'node:test';
import assert from 'node:assert/strict';
import {promotionFixture as fixture} from './retained-proof-fixtures.mjs';

test('isolated delivery actors finish initial change before approval and browser reuse',async()=>{
 const {deliveryLogins}=await import('../../scripts/delivery/promotion-scenario.mjs');
 const projectName='webapi-enterprise-local-test-11111111-1111-4111-8111-111111111111';
 const logins=deliveryLogins({projectName,bootstrapUsername:'admin'},'/private/'+projectName,'original-admin');
 const passwordById=new Map();
 for(const actor of ['first','second']){
  const client={
   login:async(name,value)=>{assert.equal(name,actor);assert.equal(value,'initial');return {id:actor,mustChangePassword:true};},
   request:async(url,{method,body})=>{
    assert.equal(url,'/auth/change-password');assert.equal(method,'POST');
    assert.equal(body.currentPassword,'initial');assert.equal(body.confirmPassword,body.newPassword);
    passwordById.set(actor,body.newPassword);
    return {id:actor,mustChangePassword:false};
   },
  };
  await logins.activate(client,{id:actor,username:actor},'initial');
  assert.equal(logins.passwordFor(actor),passwordById.get(actor));
  assert.notEqual(logins.passwordFor(actor),'initial');
  assert(!JSON.stringify(logins).includes(logins.passwordFor(actor)));
 }
 assert.notEqual(logins.passwordFor('first'),logins.passwordFor('second'));
 assert.equal(logins.passwordFor('admin'),'original-admin');
 assert.throws(()=>logins.passwordFor('unknown'));
});

test('delivery logins refuse non-fixtures, wrong accounts and incomplete password changes',async()=>{
 const {deliveryLogins}=await import('../../scripts/delivery/promotion-scenario.mjs');
 assert.throws(()=>deliveryLogins({projectName:'resident'},'/private/resident','original'));
 const projectName='webapi-enterprise-local-test-11111111-1111-4111-8111-111111111111';
 const logins=deliveryLogins({projectName,bootstrapUsername:'admin'},'/private/'+projectName,'original');
 const user={id:'actor',username:'actor'};
 const client={login:async()=>({id:'other',mustChangePassword:true}),request:assert.fail};
 await assert.rejects(logins.activate(client,user,'temporary'),/identity/);
 client.login=async()=>({id:'actor',mustChangePassword:true});
 client.request=async()=>({id:'actor',mustChangePassword:true});
 await assert.rejects(logins.activate(client,user,'temporary'),/unrestricted/);
 assert.throws(()=>logins.passwordFor('actor'));
 client.login=async()=>({id:'actor',mustChangePassword:false});
 client.request=assert.fail;
 await logins.activate(client,user,'temporary');
 assert.equal(logins.passwordFor('actor'),'temporary');
});
function retainedSource(f,projectName='webapi-enterprise-local-test-11111111-1111-4111-8111-111111111111'){const p=f.proof,b=p.backupRestore;p.projectName=projectName;b.sourceEvidenceSupported=true;p.cleanup={retainedForEvidence:true,projectName,ownerId:b.sourceOwnerId,directoryRetained:true,identityVerified:true,containersRemaining:0,volumesRemaining:1,secretFilesRemaining:3,retainedVolumeNames:[projectName+'_migration-evidence']};b.cloneCleanup={retainedForEvidence:true,projectName:b.cloneProjectName,ownerId:b.ownerId,directory:b.cloneDirectory,directoryRetained:true,identityVerified:true,containersRemaining:0,volumesRemaining:1,retainedVolumeNames:[b.cloneProjectName+'_migration-evidence'],remainingOwnedResources:1,ownerVerified:true};}
async function validate(f){const {validatePromotionProof}=await import('../../scripts/delivery/promotion-evidence.mjs');return validatePromotionProof(f.proof,f.files);}
test('complete actual observations and matching files pass',async()=>assert.equal((await validate(fixture())).passed,true));
test('promotion clone proof must bind retained migration evidence to its project',async()=>{
 const f=fixture();delete f.proof.backupRestore.cloneCleanup;
 assert.equal((await validate(f)).passed,false);
 retainedSource(f);
 assert.equal((await validate(f)).passed,true);
 f.proof.backupRestore.cloneCleanup.identityVerified=false;assert.equal((await validate(f)).passed,false);
});
test('verified promotion evidence retention is accepted while invalid retention fails',async()=>{
 const f=fixture();retainedSource(f);
 assert.equal((await validate(f)).passed,true);
 for(const mutate of [x=>x.identityVerified=false,x=>x.retainedVolumeNames=[],x=>x.projectName='foreign',x=>x.containersRemaining=1]){const broken=structuredClone(f);mutate(broken.proof.cleanup);assert.equal((await validate(broken)).passed,false);}
});
for(const [name,mutate] of [
 ['missing TEST actual request',p=>p.responses=p.responses.filter(r=>r.environmentId!=='TEST')],
 ['missing PROD actual response',p=>p.responses=p.responses.filter(r=>r.environmentId!=='PROD')],
 ['all ACK with no business facts',p=>p.verifications=[]],
 ['self verification despite different role',p=>{p.actors.verifier=p.actors.publisher;for(const v of p.verifications)v.actorId=p.actors.publisher;}],
 ['duplicate production approvers',p=>p.actors.approvers[1]=p.actors.approvers[0]],
 ['wrong source revision',p=>p.build.sourceRevision='f'.repeat(40)],
 ['wrong observed image',p=>p.build.observedImageId='sha256:'+'f'.repeat(64)],
 ['wrong binary digest',p=>p.build.observedApplications['cp.dll']='f'.repeat(64)],
 ['missing report restore',p=>delete p.backupRestore],
 ['report hash mismatch',p=>p.backupRestore.restoredHash='f'.repeat(64)],
 ['secret bearing proof',p=>p.target.apiKey='never-disclose-this'],
 ['foreign target node scope',p=>p.target.nodes[0].environmentId='TEST'],
 ['same node process reused across environments',p=>p.target.nodes[0].instanceId=p.source.nodes[0].instanceId],
 ['same upstream',p=>{for(const r of p.responses)if(r.environmentId==='PROD'&&r.status===200)r.backendId='backend-a';}],
 ['missing fault observation',p=>delete p.faults.queuedRevocation],
 ['uninspected screenshot',p=>p.screenshots[0].visuallyInspected=false],
 ['business verification bound to wrong deployment',p=>p.verifications[0].deploymentSequence=3],
 ['target node snapshot differs from deployed snapshot',p=>p.target.nodes[0].snapshotHash='f'.repeat(64)],
 ['same approver in both actual approval facts',p=>p.approvals[1].actorId=p.approvals[0].actorId],
 ['nonzero cleanup',p=>p.cleanup.volumesRemaining=1]
])test(name+' is rejected',async()=>{const f=fixture();mutate(f.proof);const r=await validate(f);assert.equal(r.passed,false);assert.ok(r.errors.length>0);});
test('changed actual report file is rejected',async()=>{const f=fixture();f.files['report.txt']=Buffer.from('wrong content');assert.equal((await validate(f)).passed,false);});
