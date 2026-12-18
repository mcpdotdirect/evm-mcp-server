#!/usr/bin/env node
// evm-cli: the server's tools from a shell. The command line itself is src/cli/main.ts.
import { main } from '../build/cli.js';

const code = await main(process.argv.slice(2));
// Open RPC connections can keep Node running, so exit once both streams are flushed.
process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
