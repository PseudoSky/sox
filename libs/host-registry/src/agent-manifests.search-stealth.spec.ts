/**
 * libs/host-registry/src/agent-manifests.search-stealth.spec.ts
 *
 * Search tool catalog: every shipped agent that mounts the `search` MCP server
 * mounts `@adhd/stealth-search`, never the retired agent-browser server or the
 * retired `scratch-agent-search` CLI, and keeps the platform's native web search
 * available as the fallback. Reads the real `extensions/agents/<name>/extension.json`
 * manifests, no fixtures.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

const AGENTS_DIR = resolve(__dirname, '../../../extensions/agents');
const STEALTH_PACKAGE = '@adhd/stealth-search';
const RETIRED = ['agent-browser/server.mjs', 'scratch-agent-search'];

interface Manifest {
  agent?: { permission?: Record<string, unknown>; tools?: unknown[] };
  render?: {
    claude?: { tools?: string[] };
    'agent-mcp'?: { mcpServers?: Record<string, { command?: string; args?: string[] }> };
  };
}

const manifests = readdirSync(AGENTS_DIR)
  .map((name) => ({ name, file: join(AGENTS_DIR, name, 'extension.json') }))
  .filter(({ file }) => existsSync(file))
  .map(({ name, file }) => ({ name, raw: readFileSync(file, 'utf8'), json: JSON.parse(readFileSync(file, 'utf8')) as Manifest }));

const searchMounting = manifests.filter(({ json }) => json.render?.['agent-mcp']?.mcpServers?.['search'] !== undefined);

describe('search tool catalog: stealth-search replaces the retired search server', () => {
  it('finds the agents that mount the search MCP server', () => {
    expect(searchMounting.length).toBeGreaterThan(0);
  });

  it.each(searchMounting.map((m) => [m.name, m] as const))('%s mounts @adhd/stealth-search via npx', (_name, m) => {
    const server = m.json.render!['agent-mcp']!.mcpServers!['search']!;
    expect(server.command).toBe('npx');
    expect(server.args).toContain(STEALTH_PACKAGE);
    expect(server.args).toContain('stealth-search-mcp');
  });

  // A native web search tool is listed only where the permission allows it (`allow`, or `ask` as the fallback).
  // A `deny`, or no websearch permission, lists no native search tool.
  it.each(searchMounting.map((m) => [m.name, m] as const))('%s native web search matches its websearch permission', (_name, m) => {
    const perm = m.json.agent?.permission?.['websearch'];
    const tools = m.json.agent?.tools ?? [];
    const claudeTools = m.json.render?.claude?.tools ?? [];
    if (perm === 'allow' || perm === 'ask') {
      expect(tools).toContain('websearch');
      // On Claude, the search MCP is only mounted where the Claude tool list names it; there the native WebSearch must sit beside it.
      if (claudeTools.includes('mcp__search__*')) expect(claudeTools).toContain('WebSearch');
    } else {
      expect(tools).not.toContain('websearch');
      expect(claudeTools).not.toContain('WebSearch');
    }
  });

  it('no shipped agent manifest references the retired agent-browser server or scratch-agent-search CLI', () => {
    const offenders = manifests.flatMap(({ name, raw }) => RETIRED.filter((r) => raw.includes(r)).map((r) => `${name}: ${r}`));
    expect(offenders).toEqual([]);
  });
});
