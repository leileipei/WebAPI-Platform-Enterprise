import {isDeepStrictEqual} from 'node:util';
import {parseRestoreManifest} from './restore-manifest.mjs';

const imageId = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const revisionLabel = 'org.opencontainers.image.revision';

export function validateConsoleRelease(binding) {
  const files = binding?.staticFiles;
  if (!imageId(binding?.platformImageId) || !imageId(binding?.imageId) ||
      binding.imageId === binding.platformImageId || !revision(binding.sourceRevision) ||
      Object.keys(binding).length !== 4 || !files || typeof files !== 'object' ||
      !Object.hasOwn(files, 'console/dist/index.html') ||
      Object.entries(files).some(([name, hash]) =>
        !/^console\/dist\/(?:[\w.-]+\/)*[\w.-]+$/.test(name) || name.split('/').some(p => p === '.' || p === '..') ||
        typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) {
    throw Error('Invalid Console release binding');
  }
}

// Only the Console uses the split image. A platform deployment cannot inherit
// an override from an unrelated build, even if the source revision is reused.
export function consoleImageFor(state, release) {
  if (!Object.hasOwn(state, 'consoleRelease')) return release.imageId;
  const binding = state.consoleRelease;
  validateConsoleRelease(binding);
  if (binding.platformImageId !== release.imageId || state.releaseId !== release.sourceRevision)
    throw Error('Console release does not belong to this platform');
  return binding.imageId;
}

function hostFiles(applications) {
  return Object.fromEntries(Object.entries(applications ?? {}).filter(([file]) => file.startsWith('console-host/')));
}

async function readConsoleImage(id, release, run) {
  if (!imageId(id)) throw Error('Invalid Console image ID');
  const images = JSON.parse((await run(['image','inspect',id])).stdout);
  const image = images[0], sourceRevision = image?.Config?.Labels?.[revisionLabel];
  if (images.length !== 1 || image?.Id !== id || image.Config?.User !== '10001:10001' || !revision(sourceRevision))
    throw Error('Console image identity mismatch');
  const identity = await run(['run','--rm','--pull','never','--network','none','--read-only',
    '--cap-drop','ALL','--security-opt','no-new-privileges','--entrypoint','cat',id,'/app/build-identity.json'],
    {maxOutputBytes:4*1024*1024});
  const build = parseRestoreManifest(identity.stdout);
  const expected = hostFiles(release.applications);
  if (build?.schemaVersion !== 1 || build.sourceRevision !== sourceRevision ||
      !expected['console-host/WebApi.ConsoleHost.dll'] || !isDeepStrictEqual(hostFiles(build.applications), expected))
    throw Error('Console host or build revision mismatch');
  const binding = {platformImageId:release.imageId, imageId:id, sourceRevision, staticFiles:build.staticFiles};
  validateConsoleRelease(binding);
  return binding;
}

export async function checkConsoleImage(binding, release, run) {
  validateConsoleRelease(binding);
  if (!isDeepStrictEqual(binding, await readConsoleImage(binding.imageId, release, run)))
    throw Error('Console image does not match the backed up release');
}

export function ownedConsole(state, resources) {
  const matches = resources.filter(r => r.Kind === 'container' &&
    r.Config?.Labels?.['com.docker.compose.service'] === 'console' &&
    r.Config.Labels['com.docker.compose.oneoff'] !== 'True');
  const service = matches[0], labels = service?.Config.Labels;
  if (matches.length !== 1 || labels['com.docker.compose.project'] !== state.projectName ||
      labels['com.webapi.runtime.owner'] !== state.ownerId || !imageId(service.Image) ||
      !/^[a-f0-9]{64}$/.test(service.Id ?? ''))
    throw Error('Expected one owned Console container with an immutable image');
  return service;
}

export async function backupConsoleState(state, release, resources, run) {
  const service = ownedConsole(state, resources);
  const selected = consoleImageFor(state, release);
  if (state.consoleRelease && service.Image !== selected) throw Error('Console image changed since restore');
  if (service.Image === release.imageId) return state;
  const binding = await readConsoleImage(service.Image, release, run);
  if (service.Config.Labels[revisionLabel] !== binding.sourceRevision ||
      (state.consoleRelease && !isDeepStrictEqual(state.consoleRelease, binding)))
    throw Error('Installed Console does not match its image');
  return {...state, consoleRelease:binding};
}

export function assertRunningConsole(state, resources) {
  const service = ownedConsole(state, resources);
  if (!service.State?.Running || service.Image !== state.consoleRelease.imageId ||
      service.Config.Labels[revisionLabel] !== state.consoleRelease.sourceRevision)
    throw Error('Running Console image differs from the restored release');
}
