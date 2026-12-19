import {verifyCompletion} from './test-completion.mjs';

if (!verifyCompletion(process.argv[2], process.argv[3])) process.exitCode = 3;
