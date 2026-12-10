/**
 * libs/host-registry/src/dispatch-verb-mapping.spec.ts
 *
 * The dispatch companion verbs (`send_message`, `list_agents`, `task_stop`) map to each host's own surface:
 *   claude   → SendMessage / ListAgents / TaskStop (derived from the logical names)
 *   opencode → send via the `subagent` tool (gated by `task`); list and stop reported as dropped
 *   codex    → send_message / list_agents / close_agent, named in the tool warning
 *   agent-mcp → list and stop ride on dispatch (task_list / task_cancel); send reported as dropped
 * Reads the real shipped researcher manifest, and uses synthetic IRs only where dispatch is off.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { agentRenderers } from './agent-renderers.js';
import { agentMcpHost } from './agent-mcp.js';
import type { AgentIr, AgentOverride, AgentRenderLoss, RenderedArtifact } from './internal.js';

const AGENTS_DIR = resolve(__dirname, '../../../extensions/agents');
const DISPATCH_VERBS = ['send_message', 'list_agents', 'task_stop'];

interface Manifest {
  agent: AgentIr;
  render?: Record<string, AgentOverride & Record<string, unknown>>;
}

function loadManifest(name: string): Manifest {
  return JSON.parse(readFileSync(join(AGENTS_DIR, name, 'extension.json'), 'utf8')) as Manifest;
}

function lostFor(artifact: RenderedArtifact): AgentRenderLoss[] {
  if (!('report' in artifact) || artifact.report === undefined) throw new Error('render must carry a report');
  return artifact.report.lost;
}

const prose = '---\nname: x\n---\nBody';

describe('claude: dispatch verbs derive to the real Claude tool names', () => {
  it('a derived list maps the logical verbs to SendMessage, ListAgents and TaskStop', () => {
    const ir: AgentIr = { name: 'x', description: 'd', tools: ['task', ...DISPATCH_VERBS] };
    const r = agentRenderers.claude.render(ir, prose, undefined);
    if (r.kind !== 'file-body') throw new Error('claude renders a file body');
    expect(r.content).toMatch(/SendMessage/);
    expect(r.content).toMatch(/ListAgents/);
    expect(r.content).toMatch(/TaskStop/);
    expect(r.content).not.toMatch(/send_message|list_agents|task_stop/);
  });
});

describe('opencode: send rides on the subagent tool; list and stop are reported', () => {
  it('researcher (task allowed): send is covered, list and stop are lost', () => {
    const m = loadManifest('researcher');
    const lost = lostFor(agentRenderers.opencode.render(m.agent, prose, m.render?.['opencode']));
    const patterns = lost.map((l) => l.pattern);
    expect(patterns).not.toContain('send_message');
    expect(patterns).toContain('list_agents');
    expect(patterns).toContain('task_stop');
    for (const l of lost) expect(l.disposition).toBe('dropped');
  });

  it('send is lost when the agent has no task permission to continue a child through', () => {
    const ir: AgentIr = { name: 'x', description: 'd', tools: ['send_message'] };
    const lost = lostFor(agentRenderers.opencode.render(ir, prose, undefined));
    expect(lost.map((l) => l.pattern)).toEqual(['send_message']);
    expect(lost[0]?.reason).toMatch(/subagent tool/);
  });
});

describe('codex: the verbs name the codex built-ins the host must enable', () => {
  it('researcher: the tool warning names send_message, list_agents and close_agent', () => {
    const m = loadManifest('researcher');
    const r = agentRenderers.codex.render(m.agent, prose, m.render?.['codex']);
    if (r.kind !== 'config-value' || r.report === undefined) throw new Error('codex carries a report');
    const warning = r.report.warnings.join('\n');
    expect(warning).toMatch(/send_message/);
    expect(warning).toMatch(/list_agents/);
    expect(warning).toMatch(/close_agent/);
  });
});

describe('agent-mcp: list and stop ride on dispatch; send is reported', () => {
  it('researcher (dispatch on): send is lost, list and stop are covered', () => {
    const m = loadManifest('researcher');
    const r = agentMcpHost.render!.render(m.agent, prose, { ...m.render?.['agent-mcp'], model: 'deepseek/deepseek-flash' });
    const lost = lostFor(r);
    const patterns = lost.map((l) => l.pattern);
    expect(patterns).toContain('send_message');
    expect(patterns).not.toContain('list_agents');
    expect(patterns).not.toContain('task_stop');
  });

  it('dispatch off: list and stop are lost as well', () => {
    const ir: AgentIr = { name: 'x', description: 'd', tools: ['task', ...DISPATCH_VERBS], permission: { task: 'deny' } };
    const r = agentMcpHost.render!.render(ir, prose, { model: 'deepseek/deepseek-flash' });
    const patterns = lostFor(r).map((l) => l.pattern);
    expect(patterns).toEqual(expect.arrayContaining(['send_message', 'list_agents', 'task_stop']));
  });

  it('an unspecified tools list requests no verbs, so reports nothing for them', () => {
    const ir: AgentIr = { name: 'x', description: 'd' };
    const r = agentMcpHost.render!.render(ir, prose, { model: 'deepseek/deepseek-flash' });
    const patterns = lostFor(r).map((l) => l.pattern);
    for (const v of DISPATCH_VERBS) expect(patterns).not.toContain(v);
  });
});
