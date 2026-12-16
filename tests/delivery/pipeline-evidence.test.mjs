import {test} from 'node:test';import assert from 'node:assert/strict';import {validatePipelineProof} from '../../scripts/delivery/pipeline-evidence.mjs';
import {pipelineFixture} from './retained-proof-fixtures.mjs';
const {files,reportSha}=pipelineFixture();
const fixture=()=>pipelineFixture().proof;
function retainedSource(p,projectName='webapi-enterprise-local-test-11111111-1111-4111-8111-111111111111'){
 p.projectName=projectName;p.backupRestore.sourceEvidenceSupported=true;
 p.cleanup={retainedForEvidence:true,projectName,ownerId:p.backupRestore.sourceOwnerId,directoryRetained:true,identityVerified:true,containersRemaining:0,volumesRemaining:1,retainedVolumeNames:[projectName+'_migration-evidence'],remainingOwnedResources:1,ownerVerified:true,originalRuntimeUntouched:true};
 const b=p.backupRestore;b.cloneCleanup={retainedForEvidence:true,projectName:b.cloneProjectName,ownerId:b.ownerId,directory:b.cloneDirectory,directoryRetained:true,identityVerified:true,containersRemaining:0,volumesRemaining:1,retainedVolumeNames:[b.cloneProjectName+'_migration-evidence'],remainingOwnedResources:1,ownerVerified:true};
}
test('complete synthetic proof fixture exercises validator schema only',()=>assert.equal(validatePipelineProof(fixture(),files).passed,true));
test('clone cleanup proof must identify and preserve its retained evidence volume',()=>{
 const p=fixture();delete p.backupRestore.cloneCleanup;
 assert.equal(validatePipelineProof(p,files).passed,false);
 retainedSource(p);
 assert.equal(validatePipelineProof(p,files).passed,true);
 p.backupRestore.cloneCleanup.retainedVolumeNames=[];assert.equal(validatePipelineProof(p,files).passed,false);
});
test('verified evidence retention is accepted without claiming empty volumes',()=>{
 const p=fixture();retainedSource(p);
 assert.equal(validatePipelineProof(p,files).passed,true);
 for(const mutate of [x=>x.cleanup.identityVerified=false,x=>x.cleanup.retainedVolumeNames=[],x=>x.cleanup.projectName='foreign',x=>x.cleanup.containersRemaining=1]){const broken=structuredClone(p);mutate(broken);assert.equal(validatePipelineProof(broken,files).passed,false);}
});
for(const [name,damage] of Object.entries({missingAck:p=>p.chains[1].stages[2].allNodesAcknowledged=false,wrongRoot:p=>p.chains[0].stages[1].behaviorHash='c'.repeat(64),wrongReport:p=>p.backupRestore.reportSha256='wrong',foreignOwner:p=>p.backupRestore.stageGroups[0].ownerId='foreign',missingStage:p=>p.backupRestore.stageGroups.pop(),emptyFaults:p=>p.faults=[],unreviewedImage:p=>p.browser.screenshots[0].visuallyInspected=false,incompleteViewport:p=>p.browser.cases[0].conflict412=false,wrongBinary:p=>p.build.observedPackageDigests={},unfinishedRun:p=>p.chains[1].runStatus='Active',independence:p=>p.chains[0].stages[0].acceptance.actedBy='creator',enterpriseClaim:p=>p.enterpriseAcceptance=true,missingCleanup:p=>p.cleanup.remainingOwnedResources=1,secret:p=>p.apiKey='exposed'}))test('proof rejects '+name,()=>{const p=fixture();damage(p);assert.equal(validatePipelineProof(p,files).passed,false);});
test('restored physical groups are unique when two historical runs share source and production',()=>{const p=fixture();p.chains[1].stages[0].environmentId=p.chains[0].stages[0].environmentId;p.chains[1].stages[3].environmentId=p.chains[0].stages[1].environmentId;p.backupRestore.stageGroups=p.backupRestore.stageGroups.filter(g=>!['env-4-0','env-4-3'].includes(g.environmentId));assert.equal(validatePipelineProof(p,files).passed,true);});
test('cold restore must preserve every earlier production report',()=>{const p=fixture();p.chains[0].stages.at(-1).evidence[0].reportId='earlier-report';p.chains[0].stages.at(-1).evidence[0].reportHash=reportSha;assert.equal(validatePipelineProof(p,files).passed,false);});

test('each actual gateway must have both authorized and foreign-key call evidence',()=>{const p=fixture();p.chains[1].stages[2].calls.pop();assert.equal(validatePipelineProof(p,files).passed,false);});

test('proof requires actual third-stage delegate wizard mapping and precheck at both widths',()=>{const p=fixture();p.browser.cases[0].thirdStageDelegateMapping=false;assert.equal(validatePipelineProof(p,files).passed,false);});
