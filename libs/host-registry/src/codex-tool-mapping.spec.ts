/**
 * libs/host-registry/src/codex-tool-mapping.spec.ts
 *
 * Codex renders an agent as a `[agents.<name>]` TOML entry (description, model, prompt). That entry has no per-agent
 * tool or permission surface, so the codex renderer reports what it cannot express instead of dropping it silently:
 * every non-allow permission rule is a dropped loss, and the tool list is a warning naming the codex built-ins the
 * host must enable. Reads the real shipped researcher manifest, no fixtures.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { agentRenderers } from './agent-renderers.js';
import type { AgentIr, AgentOverride, RenderedArtifact } from './internal.js';

const AGENTS_DIR = resolve(__dirname, '../../../extensions/agents');

interface Manifest {
  agent: AgentIr;
  render?: { codex?: AgentOverride };
}

function loadManifest(name: string): Manifest {
  return JSON.parse(readFileSync(join(AGENTS_DIR, name, 'extension.json'), 'utf8')) as Manifest;
}

function renderCodex(name: string): RenderedArtifact {
  const m = loadManifest(name);
  return agentRenderers.codex.render(m.agent, '---\nname: x\n---\nBody', m.render?.codex);
}

describe('codex renderer: tool and permission mapping is reported, not silent', () => {
  it('researcher: the entry carries description and prompt, no tool list', () => {
    const r = renderCodex('researcher');
    expect(r.kind).toBe('config-value');
    if (r.kind !== 'config-value') return;
    const value = r.value as Record<string, unknown>;
    expect(value['prompt']).toBe('Body');
    expect(Object.keys(value).sort()).toEqual(['description', 'prompt']);
  });

  it('researcher: its `deny` permission rules are reported as dropped losses', () => {
    const r = renderCodex('researcher');
    if (r.kind !== 'config-value' || r.report === undefined) throw new Error('codex render must carry a report');
    const denies = r.report.lost.filter((l) => l.action === 'deny');
    expect(denies.length).toBeGreaterThan(0);
    for (const l of denies) {
      expect(l.disposition).toBe('dropped');
      expect(l.reason).toMatch(/no per-agent permission surface/);
    }
    expect(denies.map((l) => l.source)).toContain('bash');
  });

  it('researcher: allow rules are not losses', () => {
    const r = renderCodex('researcher');
    if (r.kind !== 'config-value' || r.report === undefined) throw new Error('codex render must carry a report');
    expect(r.report.lost.every((l) => l.action !== 'allow')).toBe(true);
  });

  it('researcher: the tool warning names the codex built-ins the host must enable', () => {
    const r = renderCodex('researcher');
    if (r.kind !== 'config-value' || r.report === undefined) throw new Error('codex render must carry a report');
    const warning = r.report.warnings.join('\n');
    expect(warning).toMatch(/no per-agent tool list/);
    expect(warning).toMatch(/request_user_input/);
    expect(warning).toMatch(/spawn_agent/);
    expect(warning).toMatch(/web_search/);
  });

  it('an agent with no tools produces no tool warning', () => {
    const r = agentRenderers.codex.render({ name: 'bare', description: 'd' } as AgentIr, 'Body', undefined);
    if (r.kind !== 'config-value' || r.report === undefined) throw new Error('codex render must carry a report');
    expect(r.report.warnings).toEqual([]);
    expect(r.report.lost).toEqual([]);
  });
});
