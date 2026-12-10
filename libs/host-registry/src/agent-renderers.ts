/**
 * libs/host-registry/src/agent-renderers.ts
 *
 * Per-host agent renderers ([def:agent-renderer]) — the "author once, install
 * everywhere" half of the cross-platform rendering spec
 * (docs/spec/cross-platform-install-rendering.md). Each host module attaches the
 * matching renderer as `render` on its HostModule.
 *
 * claude  → YAML frontmatter (name, description, tools, model, version, maxTurns)
 * opencode → YAML frontmatter (name, description, mode, temperature, permission, steps)
 * codex   → TOML [agents.<name>] config value (description, model, prompt) — no
 *           step/turn-budget field known yet, so ir.steps is not rendered there.
 *
 * Renderers are pure functions of (ir, prose, override, host rule). No host
 * module hardcodes another server's registration key — concrete server keys come
 * from `override.toolMap` (data), never from a host module constant.
 */

import type { AgentIr, AgentOverride, AgentRenderLoss, AgentRenderReport, HostRenderer } from './internal.js';
import { stripFrontmatter, yamlScalar, yamlStringify } from './serialize.js';

// ─── Shared helpers ──────────────────────────────────────────────────────────

/** Resolve a logical MCP server name to its concrete registration key on a host. */
function resolveServerKey(override: AgentOverride | undefined, server: string): string {
  return override?.toolMap?.[server] ?? server;
}

/** Claude built-ins: logical (lowercase) → concrete (Titlecase). */
const CLAUDE_BUILTINS: Record<string, string> = {
  read: 'Read',
  bash: 'Bash',
  write: 'Write',
  edit: 'Edit',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  glob: 'Glob',
  grep: 'Grep',
  task: 'Task',
  todowrite: 'TodoWrite',
  question: 'AskUserQuestion',
  skill: 'Skill',
  send_message: 'SendMessage',
  list_agents: 'ListAgents',
  task_stop: 'TaskStop',
};

/**
 * Dispatch companion verbs: the message, list and stop operations on a dispatched agent. They are not
 * dispatch itself (`task`), so each host either covers them or reports them.
 */
const DISPATCH_VERBS = ['send_message', 'list_agents', 'task_stop'] as const;

/** IR tool names as written in `agent.tools`, string builtins only. */
function builtinNames(ir: AgentIr): string[] {
  return (ir.tools ?? []).filter((t): t is string => typeof t === 'string');
}

/**
 * Opencode covers `send_message` through the `subagent` tool: passing a child's `sessionID` back continues that
 * conversation, and the tool is gated by the same `task` permission that allows dispatch. Opencode documents no
 * list or stop operation for running subagents, so those two are reported as dropped.
 */
function opencodeDispatchLoss(ir: AgentIr): AgentRenderLoss[] {
  const names = new Set(builtinNames(ir));
  const lost: AgentRenderLoss[] = [];
  for (const verb of DISPATCH_VERBS) {
    if (!names.has(verb)) continue;
    if (verb === 'send_message' && names.has('task')) continue;
    lost.push({
      source: 'tools',
      pattern: verb,
      action: 'allow',
      reason:
        verb === 'send_message'
          ? 'opencode continues a child only through the subagent tool, which needs the task permission'
          : `opencode documents no ${verb === 'list_agents' ? 'list' : 'stop'} operation for running subagents`,
      disposition: 'dropped',
    });
  }
  return lost;
}

/** Split IR tools into builtin strings and MCP server refs. */
function splitTools(ir: AgentIr): { builtins: string[]; mcp: Array<{ logical: string; server: string }> } {
  const builtins: string[] = [];
  const mcp: Array<{ logical: string; server: string }> = [];
  for (const ref of ir.tools ?? []) {
    if (typeof ref === 'string') builtins.push(ref);
    else mcp.push(ref);
  }
  return { builtins, mcp };
}

// ─── claude ──────────────────────────────────────────────────────────────────

/**
 * IR `permission` deny -> claude `disallowedTools` mapping (BL 33a99177).
 * Ordered as [{tool, permKey}, ...] so the emitted `disallowedTools` list
 * follows this table's order regardless of which IR keys are actually
 * denied — e.g. edit:deny + write:deny renders "Edit, Write, NotebookEdit",
 * not "Edit, NotebookEdit, Write" (edit contributes two claude tool names,
 * write's single name sits between them).
 */
const CLAUDE_DISALLOWED_TOOL_MAP: ReadonlyArray<{ tool: string; permKey: string }> = [
  { tool: 'Edit', permKey: 'edit' },
  { tool: 'Write', permKey: 'write' },
  { tool: 'NotebookEdit', permKey: 'edit' },
];

/** Derive claude's `disallowedTools` header value from an IR/override permission map. */
function claudeDisallowedTools(
  permission: Record<string, string | Record<string, string>> | undefined,
): string[] {
  if (permission === undefined) return [];
  return CLAUDE_DISALLOWED_TOOL_MAP.filter((m) => permission[m.permKey] === 'deny').map(
    (m) => m.tool,
  );
}

const claudeRenderer: HostRenderer = {
  renderHeader(ir, override) {
    const header: Record<string, unknown> = {};
    const name = override?.name ?? ir.name;
    const description = override?.description ?? ir.description;
    if (name !== undefined) header['name'] = name;
    if (description !== undefined) header['description'] = description;

    if (override?.tools !== undefined) {
      header['tools'] = override.tools.join(', ');
    } else {
      const { builtins, mcp } = splitTools(ir);
      const concrete: string[] = builtins.map((b) => CLAUDE_BUILTINS[b] ?? b);
      for (const ref of mcp) {
        const key = resolveServerKey(override, ref.server);
        concrete.push(`mcp__${key}__*`);
      }
      if (concrete.length > 0) header['tools'] = concrete.join(', ');
    }

    header['model'] = override?.model ?? ir.model ?? 'sonnet';
    if (override?.version !== undefined) header['version'] = override.version;
    // Claude's harness-enforced turn cap. Field name is `maxTurns`, not `steps`
    // (spec §4.4) — see claude-agents categories/dispatch/agents/architect-decision.md.
    const steps = override?.steps ?? ir.steps;
    if (steps !== undefined) header['maxTurns'] = steps;

    // BL 33a99177: the IR `permission` map is opencode-shaped, but an edit/write
    // deny is a harness-level guarantee (e.g. dispatcher's never-execute rule)
    // that must survive rendering to claude too — map it to `disallowedTools`.
    const permission = override?.permission ?? ir.permission;
    const disallowedTools = claudeDisallowedTools(permission);
    if (disallowedTools.length > 0) header['disallowedTools'] = disallowedTools.join(', ');

    return header;
  },

  renderToolNames(ir, override) {
    const { mcp } = splitTools(ir);
    if (mcp.length === 0) return null;
    const lines = ['## Resolved tool names (Claude Code)', ''];
    for (const ref of mcp) {
      const key = resolveServerKey(override, ref.server);
      lines.push(`- \`${ref.logical}\` → \`mcp__${key}__*\` (server key \`${key}\`)`);
    }
    return lines.join('\n');
  },

  render(ir, prose, override) {
    const header = yamlStringify(claudeRenderer.renderHeader(ir, override));
    const body = stripFrontmatter(prose);
    const names = claudeRenderer.renderToolNames(ir, override);
    const content = `---\n${header}\n---\n${body}` + (names ? `\n${names}\n` : '\n');
    return { kind: 'file-body', content };
  },
};

// ─── opencode ────────────────────────────────────────────────────────────────

const opencodeRenderer: HostRenderer = {
  renderHeader(ir, override) {
    const header: Record<string, unknown> = {};
    const name = override?.name ?? ir.name;
    const description = override?.description ?? ir.description;
    if (name !== undefined) header['name'] = name;
    if (description !== undefined) header['description'] = description;
    // opencode needs a host model id (e.g. "deepseek/deepseek-flash"); the IR
    // model is a logical tier ("sonnet") opencode cannot resolve, so only an
    // explicit render override pins it. Unpinned agents inherit the parent
    // session's model at task() time (opencode task.ts: `next.model ?? msg.model`).
    const model = override?.model;
    if (model !== undefined) header['model'] = model;
    header['mode'] = override?.mode ?? ir.mode ?? 'all';
    const temperature = override?.temperature ?? ir.temperature;
    if (temperature !== undefined) header['temperature'] = temperature;
    const permission = override?.permission ?? ir.permission;
    if (permission !== undefined) header['permission'] = permission;
    const steps = override?.steps ?? ir.steps;
    if (steps !== undefined) header['steps'] = steps;
    return header;
  },

  renderToolNames(ir, override) {
    const { mcp } = splitTools(ir);
    if (mcp.length === 0) return null;
    const lines = ['## Resolved tool names (OpenCode)', ''];
    for (const ref of mcp) {
      const key = resolveServerKey(override, ref.server);
      lines.push(`- \`${ref.logical}\` → \`tools["${key}"].*\` (server key \`${key}\`)`);
    }
    return lines.join('\n');
  },

  render(ir, prose, override) {
    const header = yamlStringify(opencodeRenderer.renderHeader(ir, override));
    const body = stripFrontmatter(prose);
    const names = opencodeRenderer.renderToolNames(ir, override);
    const content = `---\n${header}\n---\n${body}` + (names ? `\n${names}\n` : '\n');
    const lost = opencodeDispatchLoss(ir);
    const report: AgentRenderReport = { lost, warnings: [], unbound: false, shellDisabledByLoss: false };
    return { kind: 'file-body', content, report };
  },
};

// ─── codex ───────────────────────────────────────────────────────────────────

/** Codex built-ins the agent's tools map to. They are enabled by host feature config, not by the agent entry. */
const CODEX_BUILTIN_NOTES: Readonly<Record<string, string>> = {
  question: 'request_user_input',
  task: 'spawn_agent (multi_agent_v2 feature)',
  websearch: 'web_search (host web search config)',
  send_message: 'send_message and send_input (multi_agent_v2 feature)',
  list_agents: 'list_agents (multi_agent_v2 feature)',
  task_stop: 'close_agent (multi_agent_v2 feature)',
};

/**
 * The `[agents.<name>]` entry has no per-agent tool or permission surface, so those IR fields are not rendered.
 * Each non-allow permission rule is reported as a dropped loss (a `deny` must never vanish silently), and the tool
 * list is reported as a warning naming the codex built-ins the host has to enable for it.
 */
function codexRenderReport(ir: AgentIr, override: AgentOverride | undefined): AgentRenderReport {
  const lost: AgentRenderLoss[] = [];
  const permission = override?.permission ?? ir.permission ?? {};
  for (const [key, val] of Object.entries(permission)) {
    const rules: Array<[string, string]> = typeof val === 'string' ? [['', val]] : Object.entries(val);
    for (const [pattern, action] of rules) {
      if (action === 'allow') continue;
      lost.push({
        source: key,
        pattern,
        action,
        reason: 'codex [agents.<name>] has no per-agent permission surface; host config governs this rule',
        disposition: 'dropped',
      });
    }
  }
  const warnings: string[] = [];
  const toolRefs = (ir.tools ?? []).filter((t): t is string => typeof t === 'string');
  if (toolRefs.length > 0) {
    const notes = toolRefs.map((t) => CODEX_BUILTIN_NOTES[t]).filter((n): n is string => n !== undefined);
    warnings.push(
      `codex [agents.<name>] carries no per-agent tool list (IR tools not rendered: ${toolRefs.join(', ')})` +
        (notes.length > 0 ? `; the host must enable ${notes.join(', ')}` : ''),
    );
  }
  return { lost, warnings, unbound: false, shellDisabledByLoss: false };
}

const codexRenderer: HostRenderer = {
  renderHeader(ir, override) {
    const description = override?.description ?? ir.description;
    // Only an explicit render override pins the codex model — mirror opencode's
    // deliberate no-fallback (see opencodeRenderer.renderHeader). ir.model is a
    // logical Claude tier ("opus"/"sonnet") codex cannot resolve; filling it in
    // would hand codex a Claude model id it does not serve (bug eb1ab168).
    const model = override?.model;
    const header: Record<string, unknown> = {};
    if (description !== undefined) header['description'] = description;
    if (model !== undefined) header['model'] = model;
    // ir.steps / override.steps deliberately NOT rendered: codex's
    // `[agents.<name>]` TOML schema has no known step/turn-budget field as of
    // this spec (docs/spec/cross-platform-install-rendering.md §4.4). Revisit
    // if/when codex ships an equivalent.
    return header;
  },

  renderToolNames() {
    // Codex expresses tool access in TOML, not callable prefixes — no block.
    return null;
  },

  render(ir, prose, override) {
    // Codex agents are a config entry, not a file. The prose body lands in the
    // prompt field (exact field name TBD — spec §10.4). config-merge serializes
    // this object to TOML at keyPath `agents.<name>`.
    const value: Record<string, unknown> = {
      ...codexRenderer.renderHeader(ir, override),
      prompt: stripFrontmatter(prose),
    };
    return { kind: 'config-value', value, report: codexRenderReport(ir, override) };
  },
};

// ─── Exports ─────────────────────────────────────────────────────────────────

export const agentRenderers = {
  claude: claudeRenderer,
  opencode: opencodeRenderer,
  codex: codexRenderer,
};

// Re-export types for the host modules' convenience (type-only).
export type { HostRenderer, RenderedArtifact, AgentIr, AgentOverride, AgentToolRef } from './internal.js';
export { stripFrontmatter, yamlScalar, yamlStringify };
