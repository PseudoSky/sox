/**
 * libs/host-registry/src/blank-agent.spec.ts
 *
 * The `blank` shipped agent: an empty prose body and no tool restrictions, with the cheapest model per host.
 * Validates the real manifest and renders it through the real Claude and codex renderers.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { agentRenderers } from './agent-renderers.js';
import type { AgentIr, AgentOverride, RenderedArtifact } from './internal.js';

const DIR = resolve(__dirname, '../../../extensions/agents/blank');
const manifest = JSON.parse(readFileSync(join(DIR, 'extension.json'), 'utf8')) as {
  agent: AgentIr;
  render?: Record<string, AgentOverride>;
};
const prose = readFileSync(join(DIR, 'blank.md'), 'utf8');

/** Parse the YAML frontmatter block of a rendered Claude file (simple `key: value` lines only). */
function claudeHeader(artifact: RenderedArtifact): Record<string, string> {
  if (artifact.kind !== 'file-body') throw new Error('claude must render a file body');
  const block = artifact.content.split('---\n')[1] ?? '';
  return Object.fromEntries(
    block
      .split('\n')
      .filter((l) => /^[A-Za-z]+:/.test(l))
      .map((l) => {
        const i = l.indexOf(':');
        return [l.slice(0, i), l.slice(i + 1).trim()];
      }),
  );
}

describe('blank agent', () => {
  it('has no tool or permission restriction in the agent block', () => {
    expect(manifest.agent.tools).toBeUndefined();
    expect(manifest.agent.permission).toBeUndefined();
  });

  it('has an empty prose body', () => {
    expect(prose).toBe('');
  });

  it('claude: haiku model, no tools header (all tools), no disallowedTools', () => {
    const header = claudeHeader(agentRenderers.claude.render(manifest.agent, prose, manifest.render?.['claude']));
    expect(header['model']).toBe('haiku');
    expect(header['tools']).toBeUndefined();
    expect(header['disallowedTools']).toBeUndefined();
  });

  it('codex: the cheapest GPT-5.6 tier (luna) as the model', () => {
    const r = agentRenderers.codex.render(manifest.agent, prose, manifest.render?.['codex']);
    expect(r.kind).toBe('config-value');
    if (r.kind !== 'config-value') return;
    expect((r.value as Record<string, unknown>)['model']).toBe('gpt-5.6-luna');
    expect((r.value as Record<string, unknown>)['prompt']).toBe('');
  });
});
