import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  computeMcpPlanProgress,
  getMcpConversationPlan,
  getMcpLanguageSpecs,
  MCP_CONVERSATION_PLAN,
  MCP_CORE_TOOLS,
  MCP_ENDPOINT_PATH,
  MCP_HEADER_SPECS,
  MCP_JSONRPC_REQUEST_EXAMPLE,
  MCP_LANGUAGE_SPECS,
  MCP_PROTOCOL_REVISION,
  MCP_SECURITY_RULES,
  parseCompletedMcpSteps,
  toggleMcpStepCompletion,
} from './mcp-plan';

test('MCP language matrix covers all 4 runtimes (9 server variants) and filters accurately', () => {
  assert.equal(MCP_LANGUAGE_SPECS.length, 4);
  assert.deepEqual(
    getMcpLanguageSpecs('all').map((s) => s.runtimeId),
    ['node', 'python', 'go', 'php']
  );

  const totalVariants = MCP_LANGUAGE_SPECS.reduce(
    (sum, spec) => sum + spec.variantsCovered.length,
    0
  );
  assert.equal(totalVariants, 9);

  for (const rt of ['node', 'python', 'go', 'php'] as const) {
    const filtered = getMcpLanguageSpecs(rt);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].runtimeId, rt);
    assert.ok(filtered[0].pros.length >= 2);
    assert.ok(filtered[0].cons.length >= 2);
  }
});

test('MCP contract defines stateless /mcp JSON-RPC, MCP_TOKEN auth, core tools, and auto-plugin pattern', () => {
  assert.equal(MCP_ENDPOINT_PATH, '/mcp');
  const sample = JSON.parse(MCP_JSONRPC_REQUEST_EXAMPLE) as Record<string, unknown>;
  assert.equal(sample.jsonrpc, '2.0');
  assert.equal(sample.method, 'tools/call');

  const headerNames = MCP_HEADER_SPECS.map((h) => h.name);
  assert.ok(headerNames.includes('Authorization'));
  assert.ok(headerNames.includes('Origin'));
  assert.ok(headerNames.includes('MCP-Protocol-Version'));
  assert.ok(headerNames.includes('Mcp-Method'));
  assert.ok(headerNames.includes('Mcp-Name'));

  const securityIds = MCP_SECURITY_RULES.map((r) => r.id);
  assert.ok(securityIds.includes('mcp-token-fail-closed'));
  assert.ok(securityIds.includes('origin-rebinding-guard'));

  const toolNames = MCP_CORE_TOOLS.map((t) => t.name);
  assert.ok(toolNames.includes('servant_server_info'));
  assert.ok(toolNames.includes('servant_health_check'));
  assert.ok(toolNames.includes('servant_list_plugins'));
  assert.ok(toolNames.includes('servant_invoke_plugin'));
  assert.ok(toolNames.includes('plugin_<id>_<routeSlug>'));
});

test('MCP 6-conversation playbook filters by mode and includes valid Gemini 4 handoff prompts', () => {
  assert.equal(MCP_CONVERSATION_PLAN.length, 6);
  assert.equal(getMcpConversationPlan('all').length, 6);
  assert.equal(getMcpConversationPlan('Plan').length, 1);
  assert.equal(getMcpConversationPlan('Build').length, 5);

  MCP_CONVERSATION_PLAN.forEach((step, index) => {
    assert.equal(step.stepNumber, index + 1);
    assert.ok(step.mode === 'Plan' || step.mode === 'Build');
    assert.ok(step.recommendedModel.startsWith('Gemini 4 '));
    assert.ok(step.nextConversationMode === 'Plan' || step.nextConversationMode === 'Build');
    assert.ok(step.nextConversationModel.startsWith('Gemini 4 '));
    assert.ok(step.nextConversationPrompt.length > 50);
    assert.ok(step.deliverables.length >= 3);
    assert.ok(step.acceptanceCriteria.length >= 2);
  });
});

test('progress parsing, toggling, and percentage helpers handle edge cases safely', () => {
  assert.deepEqual(parseCompletedMcpSteps(null), []);
  assert.deepEqual(parseCompletedMcpSteps('{invalid'), []);
  assert.deepEqual(parseCompletedMcpSteps('[3, 1, 1, 99, "2"]'), [1, 3]);

  const toggledOn = toggleMcpStepCompletion([], 2);
  assert.deepEqual(toggledOn, [2]);

  const toggledSecond = toggleMcpStepCompletion(toggledOn, 1);
  assert.deepEqual(toggledSecond, [1, 2]);

  const ignoredInvalid = toggleMcpStepCompletion(toggledSecond, 42);
  assert.deepEqual(ignoredInvalid, [1, 2]);

  const toggledOff = toggleMcpStepCompletion(toggledSecond, 1);
  assert.deepEqual(toggledOff, [2]);

  assert.deepEqual(computeMcpPlanProgress([]), { completed: 0, total: 6, percent: 0 });
  assert.deepEqual(computeMcpPlanProgress([1, 2, 3]), { completed: 3, total: 6, percent: 50 });
  assert.deepEqual(computeMcpPlanProgress([1, 2, 3, 4, 5, 6, 99]), {
    completed: 6,
    total: 6,
    percent: 100,
  });
});

test('docs/AGILE_PLAN.md stays synced with Sprint 8 (V2.4) MCP playbook', () => {
  const docPath = path.join(process.cwd(), 'docs', 'AGILE_PLAN.md');
  const content = readFileSync(docPath, 'utf8');
  assert.match(content, /Sprint 8 \(V2\.4\)/);
  assert.match(content, /POST \/mcp/);
  assert.match(content, /MCP_TOKEN/);
  assert.match(content, new RegExp(MCP_PROTOCOL_REVISION));
  assert.match(content, /servant_server_info/);
});
