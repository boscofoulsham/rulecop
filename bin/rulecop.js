#!/usr/bin/env node
import { main } from '../src/cli.js';

// `rulecop check | head` should not crash when head closes the pipe
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(process.exitCode || 0);
  throw e;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`rulecop: ${e.stack || e.message}\n`);
    process.exitCode = 2;
  },
);
