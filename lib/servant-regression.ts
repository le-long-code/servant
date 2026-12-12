import type { BenchmarkSample, VariantId } from './servant-types';

export type RegressionStatus =
  | 'nominal'
  | 'improved'
  | 'regression'
  | 'unbaselined';

export interface PinnedBaselineRecord {
  variantId: VariantId;
  p50Ms: number;
  memoryRssMb: number;
  codeBytes: number;
  pinnedAt?: string;
}

export interface EvaluatedBenchmarkSample extends BenchmarkSample {
  regressionStatus: RegressionStatus;
  p50DeltaPct: number | null;
  rssDeltaPct: number | null;
  codeDeltaBytes: number | null;
  baselineP50Ms: number | null;
  baselineMemoryRssMb: number | null;
}

export const REGRESSION_THRESHOLD_PCT = 10;

function roundPct(value: number): number {
  return Number(value.toFixed(1));
}

export function evaluateSampleRegression(
  sample: BenchmarkSample,
  baseline?: PinnedBaselineRecord | null
): EvaluatedBenchmarkSample {
  if (!baseline) {
    return {
      ...sample,
      regressionStatus: 'unbaselined',
      p50DeltaPct: null,
      rssDeltaPct: null,
      codeDeltaBytes: null,
      baselineP50Ms: null,
      baselineMemoryRssMb: null,
    };
  }

  const p50DeltaPct =
    baseline.p50Ms > 0
      ? roundPct(((sample.p50Ms - baseline.p50Ms) / baseline.p50Ms) * 100)
      : 0;
  const rssDeltaPct =
    baseline.memoryRssMb > 0
      ? roundPct(
          ((sample.memoryRssMb - baseline.memoryRssMb) / baseline.memoryRssMb) *
            100
        )
      : 0;
  const codeDeltaBytes = sample.codeBytes - baseline.codeBytes;

  let regressionStatus: RegressionStatus = 'nominal';
  if (
    p50DeltaPct > REGRESSION_THRESHOLD_PCT ||
    rssDeltaPct > REGRESSION_THRESHOLD_PCT
  ) {
    regressionStatus = 'regression';
  } else if (p50DeltaPct <= -5 || rssDeltaPct <= -5) {
    regressionStatus = 'improved';
  }

  return {
    ...sample,
    regressionStatus,
    p50DeltaPct,
    rssDeltaPct,
    codeDeltaBytes,
    baselineP50Ms: baseline.p50Ms,
    baselineMemoryRssMb: baseline.memoryRssMb,
  };
}

export function evaluateRunRegressions(
  samples: BenchmarkSample[],
  baselines: Partial<Record<VariantId, PinnedBaselineRecord>>
): {
  evaluatedSamples: EvaluatedBenchmarkSample[];
  regressionCount: number;
} {
  const evaluatedSamples = samples.map((sample) =>
    evaluateSampleRegression(sample, baselines[sample.variantId])
  );
  const regressionCount = evaluatedSamples.filter(
    (s) => s.regressionStatus === 'regression'
  ).length;
  return { evaluatedSamples, regressionCount };
}

function formatDelta(pct: number | null): string {
  if (pct === null) return '—';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function formatStatusLabel(status: RegressionStatus): string {
  switch (status) {
    case 'regression':
      return 'REGRESSION (>10%)';
    case 'improved':
      return 'Improved';
    case 'nominal':
      return 'Nominal';
    case 'unbaselined':
      return 'No Baseline';
  }
}

export function formatPrMarkdownReport(params: {
  runLabel: string;
  evaluatedSamples: EvaluatedBenchmarkSample[];
  createdAt?: string;
}): string {
  const timestamp = params.createdAt ?? new Date().toISOString();
  const regressions = params.evaluatedSamples.filter(
    (s) => s.regressionStatus === 'regression'
  );

  const lines: string[] = [
    `## SERVANT Benchmark Report — \`${params.runLabel}\``,
    '',
    regressions.length > 0
      ? `> **Warning:** ${regressions.length} variant(s) exceeded the +${REGRESSION_THRESHOLD_PCT}% p50 latency or RSS memory regression threshold.`
      : `> **Pass:** All ${params.evaluatedSamples.length} variants are within the +${REGRESSION_THRESHOLD_PCT}% regression budget.`,
    '',
    `Measured at: \`${timestamp}\``,
    '',
    '| Variant | Tier | Mode | Code (LOC / B) | p50 Latency | p50 Delta | RSS Memory | RSS Delta | Status |',
    '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |',
  ];

  for (const s of params.evaluatedSamples) {
    lines.push(
      `| ${s.runtimeName} (${s.frameworkName}) | ${s.tier} | ${s.mode} | ${s.codeLines} LOC / ${s.codeBytes} B | ${s.p50Ms} ms | ${formatDelta(s.p50DeltaPct)} | ${s.memoryRssMb} MB | ${formatDelta(s.rssDeltaPct)} | ${formatStatusLabel(s.regressionStatus)} |`
    );
  }

  if (regressions.length > 0) {
    lines.push('', '### Flagged Regressions');
    for (const r of regressions) {
      lines.push(
        `- **${r.runtimeName} · ${r.frameworkName}** (\`${r.variantId}\`): p50 ${formatDelta(r.p50DeltaPct)} (${r.baselineP50Ms} ms -> ${r.p50Ms} ms), RSS ${formatDelta(r.rssDeltaPct)} (${r.baselineMemoryRssMb} MB -> ${r.memoryRssMb} MB)`
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

function isPrivateOrBlockedIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) {
    return false;
  }
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return true;

  const [a, b] = nums;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function validateWebhookUrl(rawUrl: string): {
  valid: boolean;
  normalizedUrl?: string;
  error?: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Webhook URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Enter a valid URL starting with https:// or http://.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, error: 'Only https:// and http:// webhook URLs are allowed.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Webhook URLs must not embed credentials.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '::' ||
    host === '[::]' ||
    host === '::1' ||
    host === '[::1]' ||
    host.startsWith('[fe80:') ||
    host.startsWith('[fc') ||
    host.startsWith('[fd') ||
    host.startsWith('[::ffff:') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    isPrivateOrBlockedIpv4(host)
  ) {
    return {
      valid: false,
      error: 'Private, loopback, and link-local addresses are not allowed for webhook targets.',
    };
  }

  return { valid: true, normalizedUrl: parsed.toString() };
}
