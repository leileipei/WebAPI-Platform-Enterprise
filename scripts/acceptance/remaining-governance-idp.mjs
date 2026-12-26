import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

// Called only while preparing a fresh owner-specific Compose project. Realm import
// provisions a local identity provider. Product discovery, tests and login use HTTP.
export async function configureGovernanceIdp({compose, directory, owner, consoleUrl}) {
  assert.match(owner, /^[0-9a-f-]{36}$/);
  assert.equal(path.basename(directory), 'product-counts-' + owner);
  assert.equal(compose.services.host.environment.WEBAPI_PRODUCT_ACCEPTANCE_OWNER, owner);
  const base = new URL(consoleUrl);
  assert.equal(base.hostname, '127.0.0.1');
  const lock = JSON.parse(await fs.readFile(new URL('../../deploy/sso-images.lock.json', import.meta.url), 'utf8'));
  assert.match(lock.keycloak, /^quay\.io\/keycloak\/keycloak@sha256:[a-f0-9]{64}$/);
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  assert.ok(![4192, 4194, 4196, 4197, Number(base.port)].includes(port));
  const origin = 'http://localhost:' + port;
  const realm = 'remaining-governance';
  const secret = randomBytes(32).toString('base64url');
  const password = randomBytes(32).toString('base64url');
  const subject = randomUUID();
  const save = (name, value) => fs.writeFile(path.join(directory, name), value, {mode:0o600, flag:'wx'});
  await save('governance-client-secret', secret);
  await save('governance-idp-account', password);
  await save('governance-realm.json', JSON.stringify({
    realm, enabled:true, sslRequired:'none', registrationAllowed:false,
    clients:[{clientId:'governance-console', enabled:true, publicClient:false, secret,
      clientAuthenticatorType:'client-secret', standardFlowEnabled:true, directAccessGrantsEnabled:false,
      redirectUris:[base.origin + '/auth/oidc/callback/*'], webOrigins:[],
      defaultClientScopes:['profile','email'], attributes:{'pkce.code.challenge.method':'S256'}}],
    users:[{id:subject, username:'governance-idp', enabled:true, emailVerified:true,
      email:'governance@example.test', firstName:'隔离', lastName:'验收',
      credentials:[{type:'password',value:password,temporary:false}]}],
  }));
  const labels = {'com.webapi.product-acceptance.owner':owner};
  compose.volumes['governance-idp-data'] = {labels};
  compose.services.keycloak = {image:lock.keycloak, user:'0:0', labels,
    command:['start-dev','--import-realm','--http-port=' + port],
    environment:{KC_HOSTNAME:origin,KC_HOSTNAME_STRICT:'true'},
    volumes:['governance-idp-data:/opt/keycloak/data', directory + '/governance-realm.json:/opt/keycloak/data/import/realm.json:ro'],
    ports:['127.0.0.1:' + port + ':' + port]};
  const host = compose.services.host;
  Object.assign(host.environment, {
    Sso__FixtureEnabled:'true', Sso__PublicBaseUrl:base.origin, Sso__AllowedOrigins__0:origin,
    Sso__SecretFiles__governance:'/run/governance/client-secret',
    Sso__FixtureConnectOverridesJson:JSON.stringify({[origin]:'keycloak'}),
    WEBAPI_GOV_IDP_ORIGIN:origin, WEBAPI_GOV_IDP_ISSUER:origin + '/realms/' + realm,
    WEBAPI_GOV_IDP_SUBJECT:subject,
  });
  host.volumes.push(directory + '/governance-client-secret:/run/governance/client-secret:ro',
    directory + '/governance-idp-account:/run/governance/idp-account:ro');
  return {idpOrigin:origin, keycloakPort:port, image:lock.keycloak,
    privateFiles:['governance-client-secret','governance-idp-account','governance-realm.json']};
}
