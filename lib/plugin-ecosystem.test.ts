import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  getLanguagePluginSpecs,
  getPluginConversationPlan,
  LANGUAGE_PLUGIN_SPECS,
  PLUGIN_CONTROL_PLANE_ENDPOINTS,
  PLUGIN_MANIFEST_EXAMPLE,
  PLUGIN_SECURITY_REQUIREMENTS,
} from './plugin-ecosystem';
import { getAgilePlan, getArchitectureRecommendations } from './servant-catalog';

test('plugin ecosystem covers all 4 SERVANT languages and filters accurately', () => {
  assert.equal(LANGUAGE_PLUGIN_SPECS.length, 4);
  assert.deepEqual(
    getLanguagePluginSpecs('all').map((s) => s.runtimeId),
    ['node', 'python', 'go', 'php']
  );

  for (const rt of ['node', 'python', 'go', 'php'] as const) {
    const filtered = getLanguagePluginSpecs(rt);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].runtimeId, rt);
    assert.ok(filtered[0].pros.length >= 2);
    assert.ok(filtered[0].cons.length >= 2);
    assert.ok(filtered[0].variantsCovered.length >= 2);
  }
});

test('plugin manifest example, endpoints, and security requirements are valid', () => {
  const manifest = JSON.parse(PLUGIN_MANIFEST_EXAMPLE) as Record<string, unknown>;
  assert.equal(typeof manifest.id, 'string');
  assert.equal(typeof manifest.version, 'string');
  assert.equal(typeof manifest.runtime, 'string');
  assert.equal(typeof manifest.entry, 'string');
  assert.ok(Array.isArray(manifest.routes));
  assert.equal(typeof manifest.checksumSha256, 'string');

  const paths = PLUGIN_CONTROL_PLANE_ENDPOINTS.map((e) => `${e.method} ${e.path}`);
  assert.ok(paths.includes('GET /admin/plugins'));
  assert.ok(paths.includes('POST /admin/plugins/upload'));
  assert.ok(paths.includes('POST /admin/plugins/:id/activate'));
  assert.ok(paths.includes('POST /admin/plugins/:id/deactivate'));
  assert.ok(paths.includes('DELETE /admin/plugins/:id'));
  assert.ok(paths.includes('ALL /p/:pluginId/*'));

  assert.ok(PLUGIN_SECURITY_REQUIREMENTS.length >= 4);
});

test('plugin documentation file exists on disk and agile conversation playbook defines mode, model, and next prompt', () => {
  const docPath = path.join(process.cwd(), 'docs', 'PLUGIN_ECOSYSTEM.md');
  assert.ok(existsSync(docPath), `Missing documentation file: ${docPath}`);

  const recs = getArchitectureRecommendations();
  assert.ok(recs.some((r) => r.id === 'plugin-ecosystem'));

  const plan = getAgilePlan();
  assert.equal(plan.length, 6);
  for (const step of plan) {
    assert.ok(step.recommendedModel.startsWith('Gemini 4 '), `${step.sprint} should target Gemini 4`);
  }

  const conversations = getPluginConversationPlan();
  assert.equal(conversations.length, 6);
  conversations.forEach((conv, idx) => {
    assert.equal(conv.stepNumber, idx + 1);
    assert.ok(conv.mode === 'Plan' || conv.mode === 'Build');
    assert.ok(conv.recommendedModel.startsWith('Gemini 4 '));
    assert.ok(conv.nextConversationMode === 'Plan' || conv.nextConversationMode === 'Build');
    assert.ok(conv.nextConversationModel.startsWith('Gemini 4 '));
    assert.ok(conv.nextConversationPrompt.length > 40);
    assert.ok(conv.deliverables.length >= 2);
    assert.ok(conv.acceptanceCriteria.length >= 2);
  });
});
