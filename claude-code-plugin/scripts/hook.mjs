// What hooks.json runs: node hook.mjs start | wait | end. See inbox.mjs.
import { main } from './inbox.mjs';

await main(process.argv[2]);
