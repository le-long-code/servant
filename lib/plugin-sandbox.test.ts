import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCustomPluginZip,
  inspectZipArchive,
  listContractFixtures,
  readContractFixtureZip,
  resetSandbox,
  runVariantSmokeSuite,
} from './plugin-sandbox';

test('buildCustomPluginZip and inspectZipArchive produce valid, checksum-verified plugin archives', () => {
  const packed = buildCustomPluginZip({
    id: 'hello-agent',
    name: 'Hello Agent',
    version: '1.2.0',
    runtime: 'node-26',
    code: `export async function handle(req) { return { status: 200, body: { hello: req.path } }; }\n`,
  });
  assert.equal(packed.ok, true);
  if (!packed.ok) return;

  const inspection = inspectZipArchive(packed.zipBuffer);
  assert.equal(inspection.validArchive, true);
  assert.equal(inspection.manifestPresent, true);
  assert.equal(inspection.manifestValid, true);
  assert.equal(inspection.entryFilePresent, true);
  assert.equal(inspection.checksumMatch, true);
  assert.equal(inspection.manifest?.id, 'hello-agent');
});

test('inspectZipArchive flags Zip Slip and checksum mismatch in contract fixtures', () => {
  const fixtures = listContractFixtures();
  assert.equal(fixtures.length, 13);

  const zipSlipBuf = readContractFixtureZip('malicious-zip-slip-dotdot.zip');
  assert.ok(zipSlipBuf);
  const slipInspection = inspectZipArchive(zipSlipBuf!);
  assert.equal(slipInspection.entries.some((e) => !e.safe && e.safetyCode === 'ZIP_SLIP_DETECTED'), true);

  const badShaBuf = readContractFixtureZip('invalid-checksum-mismatch.zip');
  assert.ok(badShaBuf);
  const shaInspection = inspectZipArchive(badShaBuf!);
  assert.equal(shaInspection.manifestValid, true);
  assert.equal(shaInspection.checksumMatch, false);
});

test('runVariantSmokeSuite executes full lifecycle smoke checks on host-runnable templates', async () => {
  for (const variant of ['node', 'node-fastify', 'python'] as const) {
    const report = await runVariantSmokeSuite(variant);
    assert.equal(report.allPassed, true, `${variant} smoke suite failed: ${JSON.stringify(report.steps)}`);
    assert.equal(report.steps.length, 12);
    await resetSandbox(variant);
  }
});
