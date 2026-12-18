// What hooks.json runs: node hook.mjs start | first | prompt | command | wait | end. See inbox.mjs.
import { main } from './inbox.mjs';

await main(process.argv[2]);
