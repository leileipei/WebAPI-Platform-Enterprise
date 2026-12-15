import {verifyCompletion} from './test-completion.mjs';

const requireAll = Object.hasOwn(process.env, 'WEBAPI_CONTRACT_INTEGRATION_PART');
if (!verifyCompletion(process.argv[2], process.argv[3], {requireAll})) process.exitCode = 3;
