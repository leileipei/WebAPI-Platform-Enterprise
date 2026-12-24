import fs from 'node:fs/promises';import path from 'node:path';import net from 'node:net';import assert from 'node:assert/strict';import {randomUUID,randomBytes} from 'node:crypto';import {setTimeout as delay} from 'node:timers/promises';
import {execFileAndWait} from '../runtime/exec-file.mjs';
import {cleanupSsoRun,createSsoDirectory,ssoNetwork,writeSsoCredential} from './owned-run.mjs';
import {assertOwnedSsoResources} from './evidence.mjs';
import {buildPolicySource,verifyPolicySource} from '../policies/build-source.mjs';
import {sdkWorkspaceArgs} from '../acceptance-credentials.mjs';
export function ssoBuildCache() {
 const seed=process.env.WEBAPI_SSO_NUGET_SEED || 'webapi-enterprise-core-test_nuget-test';
 assert.match(seed,/^[a-z0-9][a-z0-9_.-]*$/i,'Invalid SSO package seed');
 const options=process.env.WEBAPI_SSO_OFFLINE==='1'
  ? ['--network','none','-e','NuGetAudit=false','-e','RestoreSources=/nuget-seed'] : [];
 return {seed,mount:seed+':/nuget-seed:ro',options:[...sdkWorkspaceArgs(),...options]};
}
const secret=()=>randomBytes(32).toString('base64url');
export function fixtureCookieNames(context){assertOwnedSsoResources(context,[]);return {session:'WebApi.Session.SsoFixture.'+context.owner,csrf:'WebApi.Csrf.SsoFixture.'+context.owner};}
export function validateFixtureConfiguration(context){assertOwnedSsoResources(context,[]);assert.match(context.image,/^quay\.io\/keycloak\/keycloak@sha256:[a-f0-9]{64}$/);const ports=Object.values(context.ports);assert.equal(ports.length,4);assert.equal(new Set(ports).size,4);for(const port of ports)assert.ok(Number.isInteger(port)&&port>=1024&&port<=65535&&![4192,4196,4197].includes(port),'Protected or invalid fixture port');return true;}
async function reservePorts(){const servers=[],ports={};try{for(const name of ['console','idp','controlPlane','controlPlaneB']){const server=net.createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});servers.push(server);ports[name]=server.address().port;}}finally{await Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve))));}return ports;}
export function commandFor(context, signal) {
 return async (binary,args,options={})=>{
  // Docker inspection and SQL output can contain credential hashes or live configuration.
  const operation = binary==='docker' ? 'docker '+args[0] : 'node';
  try {
   const {stdout}=await execFileAndWait(binary,args,{cwd:context.root,maxBuffer:64*1024*1024,signal,...options});
   return stdout.trim();
  } catch (error) {
   signal?.throwIfAborted();
   const diagnostic=String(error.stdout || '').match(/\b(?:error (?:CS|NU|TS|MSB)\d{3,5}|migration_[a-z_]+)\b/i)?.[0]
     || String(error.stderr || '').match(/\b(?:error (?:CS|NU|TS|MSB)\d{3,5}|migration_[a-z_]+)\b/i)?.[0];
   throw new Error(operation+' failed ('+(Number.isInteger(error.code)?error.code:'unavailable')+
     (diagnostic?', '+diagnostic:'')+').');
  }
 };
}
export const composeFor=context=>(...args)=>(context.run||commandFor(context))('docker',['compose','-p',context.project,'-f',context.directory+'/fixture-compose.json',...args]);
export async function waitFor(action,predicate,timeout=120000,signal){
 const until=Date.now()+timeout;
 while(Date.now()<until){
  signal?.throwIfAborted();
  try{const result=await action();if(predicate(result))return result;}catch(error){if(error?.fatal)throw error;}
  await delay(500,undefined,{signal});
 }
 throw Error('Isolated SSO fixture did not converge.');
}
export async function createSsoFixture({root,retainForReview=false,signal}){
 const owner=randomUUID(),project='webapi-sso-test-'+owner,directory=path.join(root,'.runtime',project),
  lock=JSON.parse(await fs.readFile(root+'/deploy/sso-images.lock.json')),images=JSON.parse(await fs.readFile(root+'/deploy/images.lock.json')),
  context={root,owner,project,directory,image:lock.keycloak,retainForReview};
 const run=commandFor(context,signal);
 const compose=composeFor({...context,run});
 Object.assign(context,{run,compose});
 Object.defineProperty(context,'signal',{value:signal});
 let dockerAttempted=false;
 await createSsoDirectory(context,{keyring:true});
 try{
  for(const name of ['postgres-password','admin-password','idp-password','idp-admin-password','client-secret']){
   signal?.throwIfAborted();
   await writeSsoCredential(directory,name,secret());
  }
  await writeSsoCredential(directory,'login-hmac',randomBytes(32).toString('base64'),0o400);
  await fs.mkdir(directory+'/observations',{mode:0o700});
  signal?.throwIfAborted();
  const ports=context.ports=await reservePorts();
  validateFixtureConfiguration(context);
  console.log('Freezing SSO source and building three isolated applications');const source=await buildPolicySource({root,outputDirectory:directory+'/build'});context.source=source;const publish=directory+'/build/publish';await fs.mkdir(publish);
  await fs.symlink(root+'/console/node_modules',source.sourceDirectory+'/console/node_modules');await run(process.execPath,[root+'/console/node_modules/typescript/bin/tsc','--noEmit'],{cwd:source.sourceDirectory+'/console'});await run(process.execPath,[root+'/console/node_modules/vite/bin/vite.js','build'],{cwd:source.sourceDirectory+'/console'});await fs.cp(source.sourceDirectory+'/console/dist',publish+'/console-dist',{recursive:true});
  const targets={'control-plane':'ControlPlane','console-host':'ConsoleHost',migrator:'Migrator','fixture-fault':'SsoFixtureHost'},script=['set -eu','export NUGET_PACKAGES=/build/.nuget','mkdir -p /build/.nuget; cp -R /nuget-seed/. /build/.nuget/'];for(const [target,name]of Object.entries(targets))script.push(`dotnet restore ${target==='fixture-fault'?'tests':'src'}/WebApi.${name}/WebApi.${name}.csproj ${target==='fixture-fault'?'':'--locked-mode'}`,`dotnet publish ${target==='fixture-fault'?'tests':'src'}/WebApi.${name}/WebApi.${name}.csproj -c Release --no-restore -o /build/publish/${target}`);
  const cache=ssoBuildCache();
  await run('docker',['volume','inspect','--format','{{.Name}}',cache.seed]);
  dockerAttempted=true;
  const labelsForRun=['--label','com.webapi.sso.owner='+owner,'--label','com.docker.compose.project='+project];
  await run('docker',['run','--rm',...cache.options,...labelsForRun,'--workdir','/build/source','-v',directory+'/build:/build','-v',cache.mount,images.sdk,'bash','-c',script.join('\n')]);await verifyPolicySource(source);
  await fs.writeFile(directory+'/build/.dockerignore','*\n!publish/\n!publish/**\n');
  const tag='webapi-sso-fixture:'+source.sourceManifestHash.slice(0,20);await fs.writeFile(directory+'/build/Dockerfile',`ARG SDK_IMAGE\nFROM \${SDK_IMAGE}\nLABEL org.opencontainers.image.revision="${source.baseCommit}" com.webapi.sso.source-manifest="${source.sourceManifestHash}"\nWORKDIR /app\nCOPY publish/ /app/\nENV DOTNET_CLI_TELEMETRY_OPTOUT=1\n`);await run('docker',['build','--build-arg','SDK_IMAGE='+images.sdk,'-t',tag,directory+'/build']);const image=JSON.parse(await run('docker',['image','inspect',tag]))[0];assert.equal(image.Config.Labels['com.webapi.sso.source-manifest'],source.sourceManifestHash);context.runtimeImage={tag,digest:image.Id,baseCommit:source.baseCommit,sourceManifestHash:source.sourceManifestHash,classification:'actual-uncommitted-build-source'};
  const providerId=randomUUID(),subject=randomUUID(),unknownSubject=randomUUID(),consoleUrl='http://127.0.0.1:'+ports.console,idpUrl='http://localhost:'+ports.idp,issuer=idpUrl+'/realms/webapi-sso-fixture';Object.assign(context,{providerId,subject,unknownSubject,endpoints:{console:consoleUrl,idp:idpUrl,issuer,controlPlane:'http://127.0.0.1:'+ports.controlPlane,controlPlaneB:'http://127.0.0.1:'+ports.controlPlaneB}});
  const realm={realm:'webapi-sso-fixture',enabled:true,eventsEnabled:true,enabledEventTypes:['LOGIN','LOGIN_ERROR','CODE_TO_TOKEN','CODE_TO_TOKEN_ERROR'],registrationAllowed:false,resetPasswordAllowed:false,rememberMe:false,sslRequired:'none',clients:[{clientId:'webapi-console',enabled:true,publicClient:false,clientAuthenticatorType:'client-secret',secret:await fs.readFile(directory+'/client-secret','utf8'),standardFlowEnabled:true,directAccessGrantsEnabled:false,redirectUris:[consoleUrl+'/auth/oidc/callback/'+providerId],webOrigins:[],defaultClientScopes:['profile','email'],attributes:{'pkce.code.challenge.method':'S256'}}],users:[]};
  for(const [id,username]of [[subject,'fixture-sso'],[unknownSubject,'fixture-unknown']])realm.users.push({id,username,enabled:true,emailVerified:true,email:username+'@example.test',firstName:'验收',lastName:username,credentials:[{type:'password',value:await fs.readFile(directory+'/idp-password','utf8'),temporary:false}]});await writeSsoCredential(directory,'realm.json',JSON.stringify(realm));
  const cookies=fixtureCookieNames(context);const labels={'com.webapi.sso.owner':owner},volumes={'pg':{labels},'idp-data':{labels},'fault-flags':{labels},'evidence':{labels}},common={image:tag,user:'0:0',working_dir:'/app',labels,volumes:[directory+'/postgres-password:/run/secrets/postgres-password:ro',directory+'/client-secret:/run/sso/enterprise:ro',directory+'/keyring:/fixture-keyring',directory+'/login-hmac:/lpm/login-hmac:ro','evidence:/evidence'],environment:{ASPNETCORE_ENVIRONMENT:'Development',ASPNETCORE_URLS:'http://0.0.0.0:8080',WEBAPI_DB_HOST:'postgres',WEBAPI_DB_NAME:'webapi',Authentication__CookieName:cookies.session,Antiforgery__CookieName:cookies.csrf,DataProtection__KeysDirectory:'/fixture-keyring',DataProtection__ApplicationName:'webapi-sso-'+owner,Redis__Connection:'redis:6379,abortConnect=false',Authentication__LoginProtection__HmacSecretFile:'/lpm/login-hmac',Authentication__LoginProtection__RedisPrefix:'webapi:sso-'+owner,Sso__FixtureEnabled:'true',Sso__PublicBaseUrl:consoleUrl,Sso__AllowedOrigins__0:idpUrl,Sso__SecretFiles__enterprise:'/run/sso/enterprise',Sso__FixtureConnectOverridesJson:JSON.stringify({[idpUrl]:'oidc-fault'})},command:['dotnet','/app/control-plane/WebApi.ControlPlane.dll']};
  const configuration={networks:{default:ssoNetwork(owner)},services:{redis:{image:images.redis,labels},postgres:{image:images.postgres,labels,environment:{POSTGRES_USER:'webapi',POSTGRES_DB:'webapi',POSTGRES_PASSWORD_FILE:'/run/secrets/postgres-password'},volumes:['pg:/var/lib/postgresql/data',directory+'/postgres-password:/run/secrets/postgres-password:ro'],healthcheck:{test:['CMD-SHELL','pg_isready -U webapi -d webapi'],interval:'2s',timeout:'3s',retries:30}},keycloak:{image:lock.keycloak,user:'0:0',labels,entrypoint:['/bin/bash','-ec','export KC_BOOTSTRAP_ADMIN_PASSWORD="$$(cat /run/secrets/idp-admin-password)"; exec /opt/keycloak/bin/kc.sh "$$@"','keycloak'],command:['start-dev','--import-realm','--http-port='+ports.idp],environment:{KC_HOSTNAME:idpUrl,KC_HOSTNAME_STRICT:'true',KC_BOOTSTRAP_ADMIN_USERNAME:'fixture-idp-admin'},volumes:['idp-data:/opt/keycloak/data',directory+'/idp-admin-password:/run/secrets/idp-admin-password:ro',directory+'/realm.json:/opt/keycloak/data/import/realm.json:ro'],ports:['127.0.0.1:'+ports.idp+':'+ports.idp]},'oidc-fault':{image:tag,labels,command:['dotnet','/app/fixture-fault/WebApi.SsoFixtureHost.dll'],environment:{ASPNETCORE_URLS:'http://0.0.0.0:'+ports.idp,FixtureTarget:'http://keycloak:'+ports.idp},volumes:['fault-flags:/fixture-flags']},'control-plane':{...common,ports:['127.0.0.1:'+ports.controlPlane+':8080']},'control-plane-b':{...common,ports:['127.0.0.1:'+ports.controlPlaneB+':8080']},console:{image:tag,labels,command:['dotnet','/app/console-host/WebApi.ConsoleHost.dll'],environment:{ASPNETCORE_ENVIRONMENT:'Development',ASPNETCORE_URLS:'http://0.0.0.0:8080',Console__DistDirectory:'/app/console-dist',Console__ControlPlaneUrl:'http://control-plane:8080'}},'console-observer':{image:tag,labels,command:['dotnet','/app/fixture-fault/WebApi.SsoFixtureHost.dll'],environment:{ASPNETCORE_URLS:'http://0.0.0.0:8080',FixtureTarget:'http://console:8080',FixtureObserve:'true',FixtureSessionCookie:cookies.session,FixtureCsrfCookie:cookies.csrf},volumes:[directory+'/observations:/fixture-observations'],ports:['127.0.0.1:'+ports.console+':8080']}},volumes};
  await writeSsoCredential(directory,'fixture-compose.json',JSON.stringify(configuration,null,2));console.log('Starting owned Postgres and real Keycloak');await compose('up','-d','--wait','postgres','redis');await run('docker',['volume','create','--label','com.webapi.sso.owner='+owner,'--label','com.docker.compose.project='+project,'--label','com.docker.compose.volume=evidence',project+'_evidence']);await run('docker',['run','--rm','--network','none',...labelsForRun,'--user','0:0','-v',project+'_evidence:/evidence',images.sdk,'bash','-c','chmod 700 /evidence']);await compose('run','--rm','-v',directory+'/admin-password:/run/secrets/admin-password:ro','-v','evidence:/evidence','-e','WEBAPI_BOOTSTRAP_USERNAME=fixture-admin','-e','WEBAPI_BOOTSTRAP_PASSWORD_FILE=/run/secrets/admin-password','-e','WEBAPI_MIGRATION_EVIDENCE_DIR=/evidence','-e','WEBAPI_MIGRATION_EVIDENCE_RECORD_MAX_BYTES=8192','-e','WEBAPI_MIGRATION_EVIDENCE_QUOTA_BYTES=33554432','-e','WEBAPI_MIGRATION_EVIDENCE_MIN_FREE_BYTES=0','-e','WEBAPI_MIGRATION_TRANSACTION_SECONDS=900','-e','WEBAPI_MIGRATION_SETTINGS_MAX_BYTES=65536','-e','WEBAPI_MIGRATION_RULE_MAX_BYTES=16384','-e','WEBAPI_MIGRATION_RULE_MAX_COUNT=100000','-e','WEBAPI_MIGRATION_TOTAL_MAX_BYTES=67108864','-e','WEBAPI_MIGRATION_RECEIPT_MAX_ROWS=100000','control-plane','dotnet','/app/migrator/WebApi.Migrator.dll','--bootstrap','--seed-catalog');await compose('exec','-T','postgres','psql','-U','webapi','-d','webapi','-At','-c',"UPDATE users SET must_change_password=false WHERE username='fixture-admin'");await compose('up','-d','keycloak','oidc-fault','control-plane','control-plane-b','console','console-observer');await Promise.all([waitFor(()=>fetch(issuer+'/.well-known/openid-configuration',{signal}),r=>r.status===200,120000,signal),waitFor(()=>fetch(consoleUrl+'/health/live',{signal}),r=>r.status===200,120000,signal),waitFor(()=>fetch(context.endpoints.controlPlane+'/health/live',{signal}),r=>r.status===200,120000,signal)]);
  const stored={...context};delete stored.run;delete stored.compose;await fs.writeFile(directory+'/review-context.json',JSON.stringify(stored,null,2),{mode:0o600});return context;
 } catch(error) {
  try { error.cleanup=await cleanupSsoRun(context,commandFor(context),{dockerAttempted,preserve:error.preserveCredentials}); }
  catch (cleanupError) { error.cleanup=cleanupError.cleanup; }
  throw error;
 }
}
export async function cleanupSsoFixture(context) {
 // Use fresh, uncancelled Docker calls after the active children have closed.
 return cleanupSsoRun(context,context.signal ? commandFor(context) : context.run || commandFor(context));
}
