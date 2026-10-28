'use strict';
/**
 * TEST FIXTURE ONLY - never shipped (the build compiles src/ only). Stand-in for the G-5 launcher: mirrors the launcher
 * in docs/design/graph-explorer/SPIKE-apigen.md section (c), shape A. It spawns the pinned apigen CLI as a plain child
 * (`detached:false`, so the child stays in the launcher's process group), relays SIGTERM/SIGINT with a SIGKILL
 * fallback, and exits when the child exits. It does not call setsid and never reads process.env: the supervisor
 * (here, the test) is the one that spawns the launcher `detached`, making it the process-group leader.
 *
 * argv: <cliBin> <clientTs> <port> <cwd>
 */
const { spawn } = require('node:child_process');

const [, , cliBin, source, port, cwd] = process.argv;
const child = spawn(process.execPath, [cliBin, 'serve', '--source', source, '--port', port], {
  shell: false,
  detached: false,
  stdio: ['ignore', 'inherit', 'inherit'],
  cwd,
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 4000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', () => process.exit(0));
