import type { RuntimeId } from './servant-types';

export interface PluginControlEndpoint {
  method: 'GET' | 'POST' | 'DELETE' | 'ALL';
  path: string;
  purpose: string;
  implementationRule: string;
}

export interface PluginSecurityRequirement {
  id: string;
  title: string;
  detail: string;
}

export interface LanguagePluginSpec {
  runtimeId: RuntimeId;
  languageName: string;
  variantsCovered: string[];
  zipSupport: {
    tier: 'stdlib' | 'extension' | 'dependency';
    label: string;
    detail: string;
  };
  payloadFormat: string;
  loadMechanism: string;
  unloadBehavior: {
    rating: 'Full' | 'Partial' | 'Request-Scoped';
    detail: string;
  };
  isolationLevel: {
    rating: 'High' | 'Medium' | 'Low';
    detail: string;
  };
  multiWorkerSync: string;
  imageAndMemoryDelta: string;
  routerConstraint: string;
  dockerVolumeNote: string;
  recommendedPattern: string;
  stdlibNotes: string;
  productionNotes: string;
  pros: string[];
  cons: string[];
}

export const PLUGIN_MANIFEST_EXAMPLE = `{
  "id": "audit-webhook",
  "name": "Audit Webhook",
  "version": "1.0.0",
  "runtime": "node-26",
  "entry": "index.mjs",
  "routes": [
    { "method": "POST", "path": "/ingest" },
    { "method": "GET", "path": "/status" }
  ],
  "permissions": ["http:outbound", "env:read:WEBHOOK_SECRET"],
  "checksumSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
}`;

export const PLUGIN_CONTROL_PLANE_ENDPOINTS: PluginControlEndpoint[] = [
  {
    method: 'GET',
    path: '/admin/plugins',
    purpose: 'List installed plugins, versions, routes, and active/inactive state.',
    implementationRule: 'Read from /app/data/registry.json protected by admin bearer auth.',
  },
  {
    method: 'POST',
    path: '/admin/plugins/upload',
    purpose: 'Upload plugin .zip, verify manifest + checksum, extract to /app/data/plugins/<id>/.',
    implementationRule: 'Validate Zip Slip & size bomb limits in staging before atomic rename; register as inactive.',
  },
  {
    method: 'POST',
    path: '/admin/plugins/:id/activate',
    purpose: 'Load entrypoint into active dispatch table and persist active status.',
    implementationRule: 'Update in-memory router map under lock + flush registry.json atomically.',
  },
  {
    method: 'POST',
    path: '/admin/plugins/:id/deactivate',
    purpose: 'Remove plugin routes from active dispatch table and release runtime handles.',
    implementationRule: 'Invoke teardown() / close WASM module or terminate worker; keep files on disk.',
  },
  {
    method: 'DELETE',
    path: '/admin/plugins/:id',
    purpose: 'Uninstall plugin completely from memory and persistent storage.',
    implementationRule: 'Force deactivate first, invalidate caches (OPcache/sys.modules), then delete /app/data/plugins/<id>.',
  },
  {
    method: 'ALL',
    path: '/p/:pluginId/*',
    purpose: 'Single dynamic catch-all dispatcher forwarding traffic to active plugins.',
    implementationRule: 'Never mutate framework root routers (Fastify/FastAPI/Fiber) post-boot; dispatch via dynamic Map.',
  },
];

export const PLUGIN_SECURITY_REQUIREMENTS: PluginSecurityRequirement[] = [
  {
    id: 'admin-auth',
    title: 'Admin RBAC & Constant-Time Auth',
    detail: 'Protect all /admin/plugins/* routes with a separate ADMIN_TOKEN Bearer header or verified admin session.',
  },
  {
    id: 'zip-slip',
    title: 'Zip Slip & Symlink Rejection',
    detail: 'Normalize every zip entry path and reject .. segments, absolute paths, drive letters, and symlinks before writing.',
  },
  {
    id: 'zip-bomb',
    title: 'Archive & Uncompressed Byte Caps',
    detail: 'Enforce strict upload size limits (e.g., 5 MB zip, 25 MB uncompressed total, max 200 entries) during stream extraction.',
  },
  {
    id: 'volume-persistence',
    title: 'Non-Root Writable /app/data Volume',
    detail: 'Update Dockerfiles (USER node / USER servant) to own /app/data/plugins and mount servant_data:/app/data in Compose.',
  },
];

export const LANGUAGE_PLUGIN_SPECS: LanguagePluginSpec[] = [
  {
    runtimeId: 'node',
    languageName: 'Node.js 26 LTS',
    variantsCovered: ['templates/node (node:http)', 'templates/node-fastify (Fastify 5)'],
    zipSupport: {
      tier: 'dependency',
      label: 'Dep / Alpine unzip',
      detail: 'node:zlib handles raw deflate/gzip only, not .zip containers; add fflate/adm-zip or shell out to Alpine busybox unzip.',
    },
    payloadFormat: 'ESM module (index.mjs) exporting register(ctx) & teardown()',
    loadMechanism: 'Dynamic import() with cache-busting query (?v=ts) or node:worker_threads Worker',
    unloadBehavior: {
      rating: 'Partial',
      detail: 'V8 never GCs cached ESM modules (memory leaks on repeated reloads); use worker.terminate() for full heap unload.',
    },
    isolationLevel: {
      rating: 'Medium',
      detail: 'Low in-process; High crash & memory isolation when executed inside node:worker_threads with MessagePort RPC.',
    },
    multiWorkerSync: 'Single Node process by default; in-memory Map stays consistent without IPC.',
    imageAndMemoryDelta: '+1–3 MB disk (fflate) · +12–20 MB RSS per active Worker thread',
    routerConstraint: 'Fastify avvio freezes plugin tree after listen(); mount one app.all("/p/:pluginId/*") dispatcher.',
    dockerVolumeNote: 'Ensure /app/data is owned by USER node inside node:26-alpine.',
    recommendedPattern: 'fflate + node:worker_threads',
    stdlibNotes: 'node:http checks req.url.startsWith("/p/") and forwards parsed body/headers to the active Worker or Map.',
    productionNotes: 'Fastify 5 keeps fast-json-stringify for core routes while delegating /p/:pluginId/* to the dynamic plugin map.',
    pros: [
      'Natural async/await JS/TS plugin authoring experience',
      'node:worker_threads provides clean terminate() unload and prevents blocking the main event loop',
      'Zero compilation toolchain needed inside the container',
    ],
    cons: [
      'No built-in .zip central directory parser in Node.js stdlib',
      'In-process ESM import() cannot be garbage-collected on deactivate or upgrade',
    ],
  },
  {
    runtimeId: 'python',
    languageName: 'Python 3.15',
    variantsCovered: ['templates/python (ThreadingHTTPServer)', 'templates/python-fastapi (FastAPI + Uvicorn)'],
    zipSupport: {
      tier: 'stdlib',
      label: 'Built-in Stdlib',
      detail: 'Native zipfile.ZipFile in Python standard library with zero external pip dependencies.',
    },
    payloadFormat: 'Python module/package (main.py) exposing handle(req) & teardown()',
    loadMechanism: 'importlib.util.spec_from_file_location + module_from_spec (or multiprocessing worker)',
    unloadBehavior: {
      rating: 'Partial',
      detail: 'Pop from sys.modules + importlib.invalidate_caches() + gc.collect(); dangling threads/closures persist unless subprocesses are used.',
    },
    isolationLevel: {
      rating: 'Low',
      detail: 'In-process plugins share interpreter GIL & memory; use multiprocessing / subprocess RPC for untrusted code.',
    },
    multiWorkerSync: 'uvicorn --workers 2 runs separate OS processes; sync via /app/data/registry.json mtime or SQLite.',
    imageAndMemoryDelta: '+0 MB deps (stdlib zipfile) · +15–25 MB RSS per plugin if isolated in subprocess',
    routerConstraint: 'Mount one @app.api_route("/p/{plugin_id}/{path:path}") catch-all in FastAPI instead of mutating app.routes.',
    dockerVolumeNote: 'Create /app/data owned by USER servant inside python:3.15-slim.',
    recommendedPattern: 'zipfile + importlib (single worker) or subprocess',
    stdlibNotes: 'ThreadingHTTPServer works cleanly with a shared dict + threading.RLock in a single process.',
    productionNotes: 'FastAPI + Uvicorn multi-worker mode requires polling registry.json mtime (or SIGHUP/worker=1) so all workers reload.',
    pros: [
      'Zero extra dependencies: zipfile and importlib are built into Python 3.15',
      'Fastest stdlib prototype path for AI/ML tool plugins',
      'Supports async plugin handlers natively in FastAPI/Uvicorn',
    ],
    cons: [
      'Multi-worker Uvicorn (--workers > 1) requires cross-process registry synchronization',
      'In-process sys.modules removal can leave lingering references if plugins spawn threads',
    ],
  },
  {
    runtimeId: 'go',
    languageName: 'Go 1.27',
    variantsCovered: ['templates/go (net/http)', 'templates/go-fiber (Fiber v2)'],
    zipSupport: {
      tier: 'stdlib',
      label: 'Built-in Stdlib',
      detail: 'Native archive/zip in Go standard library with zero external dependencies.',
    },
    payloadFormat: 'plugin.wasm (wazero) [Recommended], .go source (yaegi), or static musl binary (RPC)',
    loadMechanism: 'tetratelabs/wazero runtime instantiation, traefik/yaegi Eval, or exec.Cmd Unix socket RPC',
    unloadBehavior: {
      rating: 'Full',
      detail: 'mod.Close(ctx) in wazero or killing child RPC process frees 100% of plugin memory immediately (stdlib .so cannot unload).',
    },
    isolationLevel: {
      rating: 'High',
      detail: 'wazero WebAssembly enforces strict linear memory bounds, zero host filesystem/network leaks, and deterministic teardown.',
    },
    multiWorkerSync: 'Single static binary process; sync.RWMutex around in-memory plugin map + atomic registry.json.',
    imageAndMemoryDelta: '+8–15 MB binary size (wazero/yaegi) · preserves CGO_ENABLED=0 static build',
    routerConstraint: 'Register one http.HandleFunc("/p/", ...) or Fiber app.All("/p/:id/*", ...) dispatcher.',
    dockerVolumeNote: 'Keep alpine:3.25 final stage (not scratch) with /app/data writable by USER servant.',
    recommendedPattern: 'archive/zip + wazero (WASM)',
    stdlibNotes: 'net/http + wazero keeps CGO_ENABLED=0 and ~25 MB total image size with sub-millisecond WASM invocation.',
    productionNotes: 'Fiber v2 fasthttp router pairs cleanly with sync.RWMutex-guarded wazero module pool.',
    pros: [
      'True sandboxing & 100% deterministic memory unload via wazero WebAssembly',
      'Preserves CGO_ENABLED=0 static builds (avoids broken Go .so plugin constraints)',
      'Plugins can be authored in Go/TinyGo, Rust, or TypeScript compiled to .wasm',
    ],
    cons: [
      'Cannot execute raw .go files natively without embedding yaegi or compiling to .wasm first',
      'Adds ~8–15 MB to the compiled Go binary compared to bare net/http',
    ],
  },
  {
    runtimeId: 'php',
    languageName: 'PHP 8.6',
    variantsCovered: [
      'templates/php (CLI SAPI)',
      'templates/php-frankenphp (Caddy Worker)',
      'templates/php-fpm-nginx (2-Container Sidecar)',
    ],
    zipSupport: {
      tier: 'extension',
      label: 'ext-zip (ZipArchive)',
      detail: 'Install ext-zip (install-php-extensions zip or docker-php-ext-install zip) for native ZipArchive class.',
    },
    payloadFormat: 'PHP script (index.php) returning an anonymous closure ($request) => $response',
    loadMechanism: 'require $entryPath per request (CLI/FPM) or cached closure map (FrankenPHP worker)',
    unloadBehavior: {
      rating: 'Request-Scoped',
      detail: 'Instant zero-leak unload in CLI & PHP-FPM (+ opcache_invalidate); FrankenPHP worker needs closures or graceful worker recycle.',
    },
    isolationLevel: {
      rating: 'Medium',
      detail: 'High request isolation in PHP-FPM pools; low in persistent FrankenPHP threads (shared worker memory).',
    },
    multiWorkerSync: 'FPM pools and FrankenPHP ZTS threads share disk state via registry.json (or APCu/SQLite) + file mtime check.',
    imageAndMemoryDelta: '+2 MB (libzip) · negligible extra RSS overhead',
    routerConstraint: 'Front-controller index.php dispatches /admin/plugins/* and /p/<id>/* directly.',
    dockerVolumeNote: 'For php-fpm-nginx, mount servant_data:/app/data into BOTH php-fpm and nginx containers.',
    recommendedPattern: 'ZipArchive + closure return + opcache_invalidate',
    stdlibNotes: 'php -S reloads from disk on every HTTP request—activate/deactivate/uninstall takes effect immediately.',
    productionNotes: 'FrankenPHP workers must forbid global named classes/functions (use closures or exit worker loop on version bump); FPM must call opcache_invalidate().',
    pros: [
      'CLI and PHP-FPM give effortless, zero-leak hot reload and uninstall on the next request',
      'Tiny memory delta (+2 MB for libzip)',
      'Front-controller routing needs no static router workarounds',
    ],
    cons: [
      'FrankenPHP persistent worker mode throws fatal Cannot redeclare errors if plugins define global symbols',
      'php-fpm-nginx requires synchronizing volume mounts across two containers',
    ],
  },
];

export function getLanguagePluginSpecs(runtimeFilter?: RuntimeId | 'all'): LanguagePluginSpec[] {
  if (!runtimeFilter || runtimeFilter === 'all') {
    return LANGUAGE_PLUGIN_SPECS;
  }
  return LANGUAGE_PLUGIN_SPECS.filter((spec) => spec.runtimeId === runtimeFilter);
}
