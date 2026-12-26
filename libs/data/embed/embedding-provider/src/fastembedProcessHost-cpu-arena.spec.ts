/**
 * The fastembed host must create its ONNX session with the CPU memory arena
 * OFF. With it on, bge-base holds ~900 MB after a long input and ~3 GB after a
 * 64-text batch, for the life of the process. fastembed forwards no session
 * options, so this pins what actually reaches `InferenceSession.create`.
 *
 * Forks the REAL `fastembedProcessHost.ts` with a preload that records the
 * session options. Scratch-cloned model only (BL-230d1d2a; never a download).
 */
import { fork, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { isModelCached } from './index.js';
import { EMBED_SCRATCH_KEY, embedScratchOrNull } from './test-support/scratchModelCache.js';

const HOST_PATH = path.resolve(__dirname, 'fastembedProcessHost.ts');
const SCRATCH = embedScratchOrNull(inject(EMBED_SCRATCH_KEY));
if (SCRATCH === null) throw new Error('run through the project vitest config: no scratch model cache was provided');
const CACHE_DIR = SCRATCH.modelCache;
const MODEL_SEEDED = isModelCached(CACHE_DIR, 'fast-bge-small-en-v1.5');

let child: ChildProcess | undefined;
let dir: string | undefined;
afterEach(() => {
  child?.kill('SIGKILL');
  child = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('fastembed host session options', () => {
  it.skipIf(!MODEL_SEEDED)('creates the ONNX session with enableCpuMemArena: false', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-arena-'));
    const preload = path.join(dir, 'record-session-options.mjs');
    // Wrap onnxruntime-node's create BEFORE the host runs — the same copy fastembed loads.
    fs.writeFileSync(
      preload,
      [
        `import { createRequire } from 'node:module';`,
        `const fe = createRequire(${JSON.stringify(pathToFileURL(HOST_PATH).href)}).resolve('fastembed');`,
        `const ort = createRequire(fe)('onnxruntime-node');`,
        `const create = ort.InferenceSession.create;`,
        `ort.InferenceSession.create = (model, options, ...rest) => {`,
        `  process.send({ recorded: options });`,
        `  return create.call(ort.InferenceSession, model, options, ...rest);`,
        `};`,
      ].join('\n'),
    );
    const c = fork(HOST_PATH, [], {
      execArgv: ['--import', 'tsx', '--import', pathToFileURL(preload).href],
      env: {
        ...process.env,
        SOX_EMBED_EXECUTION_PROVIDER: 'cpu',
        SOX_FASTEMBED_LOCK_PATH: path.join(dir, 'host.lock'),
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child = c;
    const recorded: unknown[] = [];
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      c.on('message', (m: Record<string, unknown>) => {
        if ('recorded' in m) recorded.push(m['recorded']);
        if (m['id'] === 1) resolve(m);
      });
      c.on('exit', (code, signal) => reject(new Error(`host exited ${code} ${signal}`)));
      c.send({ id: 1, type: 'init', model: 'bge-small-en-v1.5', cacheDir: CACHE_DIR });
    });

    expect(reply['initOk']).toBe(true);
    expect(recorded).toEqual([expect.objectContaining({ enableCpuMemArena: false, graphOptimizationLevel: 'all' })]);
  }, 120_000);
});
