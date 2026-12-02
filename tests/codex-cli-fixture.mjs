#!/usr/bin/env node
// CLI metadata for transport fixtures that supply their own server process.
if (process.argv.includes('--version')) console.log('codex-cli 0.0.0-fixture');
else if (process.argv.slice(2).join(' ') === 'app-server --help') console.log('--listen --ws-auth --ws-token-file');
else process.exitCode = 1;
