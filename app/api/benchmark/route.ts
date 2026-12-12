import { NextRequest, NextResponse } from 'next/server';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  buildReferenceBenchmark,
  calculateCodeMetrics,
  getRuntimeTemplate,
  RUNTIME_TEMPLATES,
} from '@/lib/servant-catalog';
import type { BenchmarkSample, RuntimeId } from '@/lib/servant-types';

const VALID_RUNTIMES = new Set<RuntimeId>(['node', 'python', 'go', 'php']);

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error('Failed to acquire port')));
      }
    });
  });
}

async function readProcessRssMb(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/VmRSS:\s+(\d+)\s+kB/);
    if (match) {
      return Number((Number(match[1]) / 1024).toFixed(1));
    }
  } catch {
    // Fallback below if /proc is restricted
  }
  return null;
}

async function waitForServer(url: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) return;
    } catch {
      // Retry shortly
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Server did not become ready in time');
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

async function runLiveHostProbe(runtimeId: 'node' | 'python'): Promise<BenchmarkSample | null> {
  const template = getRuntimeTemplate(runtimeId);
  const entryPath =
    runtimeId === 'node'
      ? path.join(process.cwd(), 'templates', 'node', 'server.mjs')
      : path.join(process.cwd(), 'templates', 'python', 'server.py');

  const source = await readFile(entryPath, 'utf8');
  const codeMetrics = calculateCodeMetrics(source);
  const port = await getFreePort();
  const cmd = runtimeId === 'node' ? process.execPath : 'python3';

  const spawnStart = performance.now();
  const child = spawn(cmd, [entryPath], {
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
  });

  try {
    await waitForServer(`http://127.0.0.1:${port}/health`, 4000);
    const coldStartMs = Number((performance.now() - spawnStart).toFixed(1));

    // Warmup calls
    for (let i = 0; i < 5; i++) {
      await fetch(`http://127.0.0.1:${port}/`, { cache: 'no-store' });
    }

    const latencies: number[] = [];
    let samplePayload = '';
    const batchStart = performance.now();
    const iterations = 40;

    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}/`, { cache: 'no-store' });
      const text = await res.text();
      latencies.push(performance.now() - t0);
      if (i === iterations - 1) samplePayload = text;
    }
    const totalBatchMs = performance.now() - batchStart;

    const rssMb = child.pid ? await readProcessRssMb(child.pid) : null;
    const sorted = [...latencies].sort((a, b) => a - b);
    const avgMs = Number(
      (latencies.reduce((acc, v) => acc + v, 0) / latencies.length).toFixed(2)
    );

    return {
      runtimeId,
      runtimeName: template.name,
      version:
        runtimeId === 'node'
          ? `${template.version} (Host ${process.version})`
          : `${template.version} (Host Python3)`,
      mode: 'live',
      coldStartMs,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      avgMs,
      requestsPerSec: Math.round((iterations / totalBatchMs) * 1000),
      memoryRssMb: rssMb ?? template.referenceBenchmark.memoryRssMb,
      imageSizeMb: template.referenceBenchmark.imageSizeMb,
      codeLines: codeMetrics.nonEmptyLines,
      codeBytes: codeMetrics.bytes,
      samplePayload,
      measuredAt: new Date().toISOString(),
      note: 'Live HTTP probe & Linux /proc VmRSS measurement on studio host',
    };
  } catch {
    return null;
  } finally {
    if (child.pid) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export async function GET() {
  const baselines = RUNTIME_TEMPLATES.map((t) => buildReferenceBenchmark(t.id));
  return NextResponse.json({
    hostCapabilities: {
      node: true,
      python: true,
      go: false,
      php: false,
    },
    samples: baselines,
  });
}

export async function POST(req: NextRequest) {
  let requested: RuntimeId[] = ['node', 'python', 'go', 'php'];
  try {
    const body = (await req.json()) as { runtimes?: string[] };
    if (Array.isArray(body?.runtimes) && body.runtimes.length > 0) {
      const filtered = body.runtimes.filter((r): r is RuntimeId =>
        VALID_RUNTIMES.has(r as RuntimeId)
      );
      if (filtered.length > 0) {
        requested = filtered;
      }
    }
  } catch {
    // Default to all runtimes when body is empty
  }

  const results: BenchmarkSample[] = [];
  for (const rt of requested) {
    if (rt === 'node' || rt === 'python') {
      const live = await runLiveHostProbe(rt);
      results.push(live ?? buildReferenceBenchmark(rt));
    } else {
      results.push(buildReferenceBenchmark(rt));
    }
  }

  return NextResponse.json({
    samples: results,
    executedAt: new Date().toISOString(),
  });
}
