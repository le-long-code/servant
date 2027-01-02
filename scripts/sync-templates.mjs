#!/usr/bin/env node
/**
 * SERVANT template parity checker & sync helper.
 *
 * Keeps standalone Docker-buildable template variants in sync without breaking
 * Coolify's per-template build contexts (zero symlinks, zero parent-dir imports).
 *
 * Usage:
 *   node scripts/sync-templates.mjs --check   # Exit 1 if any drift is detected (CI mode)
 *   node scripts/sync-templates.mjs           # Sync target variants from canonical sources
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SYNC_RULES = [
  // Exact byte-for-byte parity pairs
  {
    source: 'templates/php/plugin_manager.php',
    target: 'templates/php-frankenphp/plugin_manager.php',
    mode: 'exact',
  },
  {
    source: 'templates/php/plugin_manager.php',
    target: 'templates/php-fpm-nginx/plugin_manager.php',
    mode: 'exact',
  },
  {
    source: 'templates/python/plugin_manager.py',
    target: 'templates/python-fastapi/plugin_manager.py',
    mode: 'exact',
  },
  {
    source: 'templates/node/plugin-manager.mjs',
    target: 'templates/node-fastify/plugin-manager.mjs',
    mode: 'exact',
  },
  {
    source: 'templates/go/pg_bridge.go',
    target: 'templates/go-fiber/pg_bridge.go',
    mode: 'exact',
  },

  // Parameterized MCP server variants (runtime + tier constants only)
  {
    source: 'templates/node/mcp-server.mjs',
    target: 'templates/node-fastify/mcp-server.mjs',
    mode: 'replace',
    replacements: [
      ["    runtime = 'node-26-lts',", "    runtime = 'node-26-fastify',"],
      ["    tier = 'stdlib',", "    tier = 'production',"],
    ],
  },
  {
    source: 'templates/python/mcp_server.py',
    target: 'templates/python-fastapi/mcp_server.py',
    mode: 'replace',
    replacements: [
      ['        runtime: str = "python-3.15",', '        runtime: str = "python-3.15-fastapi",'],
      ['        tier: str = "stdlib",', '        tier: str = "production",'],
    ],
  },
  {
    source: 'templates/go/mcp_server.go',
    target: 'templates/go-fiber/mcp_server.go',
    mode: 'replace',
    replacements: [
      ['\t\trt = "go-1.27"', '\t\trt = "go-1.27-fiber"'],
      ['\t\ttier = "stdlib"', '\t\ttier = "production"'],
    ],
  },
  {
    source: 'templates/php/mcp_server.php',
    target: 'templates/php-frankenphp/mcp_server.php',
    mode: 'replace',
    replacements: [
      ["        string $runtime = 'php-8.6',", "        string $runtime = 'php-8.6-frankenphp',"],
      ["        string $tier = 'stdlib',", "        string $tier = 'production',"],
    ],
  },
  {
    source: 'templates/php/mcp_server.php',
    target: 'templates/php-fpm-nginx/mcp_server.php',
    mode: 'replace',
    replacements: [
      ["        string $runtime = 'php-8.6',", "        string $runtime = 'php-8.6-fpm-nginx',"],
      ["        string $tier = 'stdlib',", "        string $tier = 'production',"],
    ],
  },

  // Go plugin_manager differs intentionally by MaxPluginEntryCount type (int64 vs int)
  {
    source: 'templates/go/plugin_manager.go',
    target: 'templates/go-fiber/plugin_manager.go',
    mode: 'replace',
    replacements: [
      ['\tMaxPluginEntryCount        int64', '\tMaxPluginEntryCount        int'],
      [
        '\t\tMaxPluginEntryCount:        parseBoundedIntEnv("MAX_PLUGIN_ENTRY_COUNT", MaxPluginEntryCount, 1, MaxPluginEntryCountCeiling),',
        '\t\tMaxPluginEntryCount:        parseBoundedIntEnvAsInt("MAX_PLUGIN_ENTRY_COUNT", MaxPluginEntryCount, 1, MaxPluginEntryCountCeiling),',
      ],
      [
        '}\n\n// ResolvePluginLimits reads optional env overrides and clamps them to safe hard ceilings.',
        '}\n\nfunc parseBoundedIntEnvAsInt(name string, fallback, minVal, maxVal int) int {\n\traw := strings.TrimSpace(os.Getenv(name))\n\tif raw == "" {\n\t\treturn fallback\n\t}\n\tparsed, err := strconv.Atoi(raw)\n\tif err != nil || parsed < minVal {\n\t\treturn fallback\n\t}\n\tif parsed > maxVal {\n\t\treturn maxVal\n\t}\n\treturn parsed\n}\n\n// ResolvePluginLimits reads optional env overrides and clamps them to safe hard ceilings.',
      ],
      ['\tmemoryPages := uint32(maxMemoryMb) * 16 // 1 WASM page = 64 KiB', '\tmemoryPages := uint32(maxMemoryMb) * 16'],
      ['\n\t// Register confined host ABI under "servant" module namespace.\n', '\n'],
    ],
  },
];

function renderExpected(rule, sourceContent) {
  let out = sourceContent;
  if (rule.mode === 'replace') {
    for (const [from, to] of rule.replacements) {
      if (!out.includes(from)) {
        throw new Error(`Replacement source snippet not found in ${rule.source}: ${JSON.stringify(from)}`);
      }
      out = out.replace(from, to);
    }
  }
  return out;
}

function firstDiffLine(expected, actual) {
  const eLines = expected.split('\n');
  const aLines = actual.split('\n');
  const max = Math.max(eLines.length, aLines.length);
  for (let i = 0; i < max; i += 1) {
    if (eLines[i] !== aLines[i]) {
      return { line: i + 1, expected: eLines[i], actual: aLines[i] };
    }
  }
  return null;
}

const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');

let drifted = 0;
let checked = 0;

for (const rule of SYNC_RULES) {
  const srcPath = path.join(ROOT, rule.source);
  const dstPath = path.join(ROOT, rule.target);
  const srcContent = fs.readFileSync(srcPath, 'utf8');
  const expected = renderExpected(rule, srcContent);
  const actual = fs.existsSync(dstPath) ? fs.readFileSync(dstPath, 'utf8') : null;
  checked += 1;

  if (actual === expected) {
    continue;
  }

  drifted += 1;
  if (checkOnly) {
    const diff = actual === null ? null : firstDiffLine(expected, actual);
    console.error(`[DRIFT] ${rule.source} -> ${rule.target}`);
    if (diff) {
      console.error(`  first difference at line ${diff.line}:`);
      console.error(`    expected: ${JSON.stringify(diff.expected)}`);
      console.error(`    actual:   ${JSON.stringify(diff.actual)}`);
    } else {
      console.error('  target file is missing');
    }
  } else {
    fs.writeFileSync(dstPath, expected, 'utf8');
    console.log(`[SYNC] ${rule.source} -> ${rule.target}`);
  }
}

if (checkOnly) {
  if (drifted > 0) {
    console.error(`\nTemplate drift detected in ${drifted}/${checked} pair(s). Run: node scripts/sync-templates.mjs`);
    process.exit(1);
  }
  console.log(`Template parity check passed (${checked}/${checked} pairs in sync).`);
} else if (drifted === 0) {
  console.log(`All ${checked} template pairs are already in sync.`);
} else {
  console.log(`Synced ${drifted}/${checked} template pair(s).`);
}
