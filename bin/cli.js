#!/usr/bin/env node

import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { spawn } from 'child_process';
import { createRequire } from 'module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const require = createRequire(import.meta.url);

// Parse command line arguments
const args = process.argv.slice(2);
const httpMode = args.includes('--http') || args.includes('-h');

// Nothing may be written to stdout before the server starts: in stdio mode it carries JSON-RPC.

// Determine which file to execute
const scriptPath = resolve(__dirname, '../build', httpMode ? 'http-server.js' : 'index.js');

try {
  // Check if the built files exist
  require.resolve(scriptPath);
  
  // Execute the server
  const server = spawn('node', [scriptPath], {
    stdio: 'inherit',
    shell: false
  });

  server.on('error', (err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });

  // Pass the server's exit status on, so a refused startup fails for the caller too. A server
  // stopped by a signal this wrapper forwarded counts as a clean stop.
  let stopping = false;
  server.on('exit', (code) => process.exit(code ?? (stopping ? 0 : 1)));

  // Handle clean shutdown
  const cleanup = () => {
    stopping = true;
    if (!server.killed) {
      server.kill();
    }
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('exit', cleanup);

} catch (error) {
  console.error('Error: Server files not found. The package may not be built correctly.');
  console.error('Please try reinstalling the package or contact the maintainers.');
  console.error(error);
  process.exit(1);
} 