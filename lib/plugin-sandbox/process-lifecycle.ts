import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX_VARIANTS } from './variants-and-fixtures';

// Ephemeral in-memory sandbox server state (survives Next.js dev route reloads)
interface SandboxInstance {
  variantId: 'node' | 'node-fastify' | 'python';
  port: number;
  dataDir: string;
  child: ChildProcess;
  startedAt: string;
}

interface SandboxGlobalState {
  adminToken: string;
  instances: Map<string, SandboxInstance>;
  starting: Map<string, Promise<SandboxInstance>>;
}

const g = globalThis as unknown as { __servantPluginSandboxState?: SandboxGlobalState };
if (!g.__servantPluginSandboxState) {
  g.__servantPluginSandboxState = {
    adminToken: randomBytes(24).toString('hex'),
    instances: new Map(),
    starting: new Map(),
  };
}

function getSandboxState(): SandboxGlobalState {
  if (!g.__servantPluginSandboxState!.starting) {
    g.__servantPluginSandboxState!.starting = new Map();
  }
  return g.__servantPluginSandboxState!;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to bind ephemeral loopback port')));
      }
    });
  });
}

async function waitForSandboxHealth(baseUrl: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { cache: 'no-store' });
      if (res.ok) return;
    } catch {
      // Retry shortly
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Sandbox server did not pass /health within timeout');
}

export function isHostRunnableVariant(
  variantId: string
): variantId is 'node' | 'node-fastify' | 'python' {
  return variantId === 'node' || variantId === 'node-fastify' || variantId === 'python';
}

const SANDBOX_BASE_DIR = path.resolve(os.tmpdir(), 'servant-studio-plugin-sandbox');
const ALLOWED_SANDBOX_DIR_NAMES = new Set<string>(SANDBOX_VARIANTS.map((v) => v.variantId));

export function getSandboxDataDir(variantId: string): string {
  const safeId = ALLOWED_SANDBOX_DIR_NAMES.has(variantId) ? variantId : '';
  if (!safeId) {
    throw new Error(`Invalid sandbox variant id: ${variantId}`);
  }
  const resolved = path.resolve(SANDBOX_BASE_DIR, safeId);
  if (!resolved.startsWith(SANDBOX_BASE_DIR + path.sep)) {
    throw new Error('Sandbox path escapes base directory');
  }
  return resolved;
}

export async function ensureSandboxRunning(
  variantId: 'node' | 'node-fastify' | 'python'
): Promise<SandboxInstance> {
  const state = getSandboxState();

  const inflight = state.starting.get(variantId);
  if (inflight) {
    return inflight;
  }

  const startPromise = (async (): Promise<SandboxInstance> => {
    const existing = state.instances.get(variantId);

    if (existing && existing.child.exitCode === null && !existing.child.killed) {
      try {
        const check = await fetch(`http://127.0.0.1:${existing.port}/health`, {
          cache: 'no-store',
        });
        if (check.ok) {
          return existing;
        }
      } catch {
        // Respawn below
      }
    }

    if (existing && existing.child.pid) {
      try {
        existing.child.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors
      }
      state.instances.delete(variantId);
    }

    const dataDir = getSandboxDataDir(variantId);
    mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
    const port = await getFreePort();

    let cmd: string;
    let args: string[];
    if (variantId === 'node') {
      cmd = 'node';
      args = [path.join(process.cwd(), 'templates', 'node', 'server.mjs')];
    } else if (variantId === 'node-fastify') {
      cmd = 'node';
      args = [path.join(process.cwd(), 'templates', 'node-fastify', 'server.mjs')];
    } else {
      cmd = 'python3';
      args = [path.join(process.cwd(), 'templates', 'python', 'server.py')];
    }

    const child = spawn(cmd, args, {
      shell: false,
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: String(port),
        SERVANT_DATA_DIR: dataDir,
        ADMIN_TOKEN: state.adminToken,
        PYTHONUNBUFFERED: '1',
      },
    });

    child.on('exit', () => {
      const cur = state.instances.get(variantId);
      if (cur && cur.child === child) {
        state.instances.delete(variantId);
      }
    });

    const instance: SandboxInstance = {
      variantId,
      port,
      dataDir,
      child,
      startedAt: new Date().toISOString(),
    };

    try {
      await waitForSandboxHealth(`http://127.0.0.1:${port}`, 5000);
      state.instances.set(variantId, instance);
      return instance;
    } catch (err) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore cleanup
      }
      throw err;
    }
  })();

  state.starting.set(variantId, startPromise);
  try {
    return await startPromise;
  } finally {
    if (state.starting.get(variantId) === startPromise) {
      state.starting.delete(variantId);
    }
  }
}

export async function resetSandbox(variantId: 'node' | 'node-fastify' | 'python'): Promise<void> {
  const state = getSandboxState();
  const inflight = state.starting.get(variantId);
  if (inflight) {
    try {
      await inflight;
    } catch {
      // Ignore startup error prior to reset
    }
  }
  const existing = state.instances.get(variantId);
  if (existing) {
    try {
      existing.child.kill('SIGTERM');
    } catch {
      // Ignore
    }
    state.instances.delete(variantId);
    await new Promise((r) => setTimeout(r, 80));
  }
  const dataDir = getSandboxDataDir(variantId);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
}

export async function callSandboxHttp(params: {
  variantId: 'node' | 'node-fastify' | 'python';
  method: string;
  reqPath: string;
  authMode?: 'valid' | 'missing' | 'invalid';
  contentType?: string;
  body?: Buffer | string;
}): Promise<{ status: number; body: unknown; latencyMs: number }> {
  const instance = await ensureSandboxRunning(params.variantId);
  const state = getSandboxState();
  const headers: Record<string, string> = {};

  if (params.authMode === 'valid') {
    headers.Authorization = `Bearer ${state.adminToken}`;
  } else if (params.authMode === 'invalid') {
    headers.Authorization = 'Bearer invalid-sandbox-token';
  }

  if (params.contentType) {
    headers['Content-Type'] = params.contentType;
  }

  const started = performance.now();
  const res = await fetch(`http://127.0.0.1:${instance.port}${params.reqPath}`, {
    method: params.method,
    headers,
    body: params.body as BodyInit | undefined,
    cache: 'no-store',
  });
  const latencyMs = Number((performance.now() - started).toFixed(2));
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Keep text response
  }
  return { status: res.status, body: parsed, latencyMs };
}
