#!/usr/bin/env node
/**
 * Fill the fastembed model cache on a CI runner.
 *
 * fastembed@2.1.0 downloads `fast-*` models from a Google Storage bucket that now
 * refuses anonymous reads (403), so a runner with an empty cache cannot run the
 * real-inference tests. Qdrant publishes the same models on HuggingFace; this
 * copies them, at pinned revisions, to where fastembed looks first. The ONNX
 * bytes differ from the old tarballs, so this is for tests only.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MODELS = [
  {
    dir: 'fast-bge-small-en-v1.5',
    repo: 'Qdrant/bge-small-en-v1.5-onnx-Q',
    revision: 'aa8f8b060edb00e03bfdd08813a2949946c8ba55',
  },
  {
    dir: 'fast-bge-base-en-v1.5',
    repo: 'Qdrant/bge-base-en-v1.5-onnx-Q',
    revision: '199291fdd1aa89faf9c20b722dc72ad5e17aa0d0',
  },
];
const FILES = [
  'config.json',
  'model_optimized.onnx',
  'ort_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.txt',
];

const root =
  process.env.SOX_EMBED_CACHE_DIR ??
  path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'sox', 'models');

for (const { dir, repo, revision } of MODELS) {
  const final = path.join(root, dir);
  if (fs.existsSync(final)) {
    console.log(`${dir}: already cached`);
    continue;
  }
  const staging = `${final}.partial-${process.pid}`;
  fs.mkdirSync(staging, { recursive: true });
  for (const file of FILES) {
    const url = `https://huggingface.co/${repo}/resolve/${revision}/${file}`;
    const res = await fetch(url);
    if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
    const target = path.join(staging, file);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(target));
    console.log(`${dir}/${file} ${createHash('sha256').update(fs.readFileSync(target)).digest('hex')}`);
  }
  fs.renameSync(staging, final);
}
