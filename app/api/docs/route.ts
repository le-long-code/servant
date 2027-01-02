import { NextResponse } from 'next/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const DOC_FILES = [
  { id: 'readme', title: 'README.md', path: 'README.md' },
  { id: 'vps-cloud-init', title: 'IONOS VPS & Cloud-Init Guide', path: 'docs/VPS_CLOUD_INIT.md' },
  { id: 'coolify', title: 'Coolify Deploy Guide', path: 'docs/COOLIFY_DEPLOY.md' },
  { id: 'coolify-all-servers-testing', title: 'Coolify All-Servers Testing Guide', path: 'docs/COOLIFY_ALL_SERVERS_TESTING.md' },
  { id: 'github-actions-testing-plan', title: 'GitHub Actions Testing Plan', path: 'docs/GITHUB_ACTIONS_TESTING_PLAN.md' },
  { id: 'benchmark', title: 'Benchmarking Methodology', path: 'docs/BENCHMARKING.md' },
  { id: 'plugin-ecosystem', title: 'Dynamic Plugin Ecosystem', path: 'docs/PLUGIN_ECOSYSTEM.md' },
  { id: 'decisions', title: 'Architecture & Pros/Cons', path: 'docs/ARCHITECTURE_DECISIONS.md' },
  { id: 'release-v2-2', title: 'V2.2 Release Checklist & V2.3 Backlog', path: 'docs/RELEASE_V2.2.md' },
  { id: 'agile', title: 'Agile Plan (AI Studio)', path: 'docs/AGILE_PLAN.md' },
  { id: 'contributing', title: 'Contributing', path: 'CONTRIBUTING.md' },
  { id: 'changelog', title: 'Changelog', path: 'CHANGELOG.md' },
  { id: 'plugin-manifest-schema', title: 'Plugin Manifest Schema (JSON)', path: 'docs/plugin-contract/manifest.schema.json' },
  { id: 'plugin-registry-schema', title: 'Plugin Registry Schema (JSON)', path: 'docs/plugin-contract/registry.schema.json' },
  { id: 'plugin-openapi', title: 'Plugin Control Plane (OpenAPI 3.1)', path: 'docs/plugin-contract/openapi.json' },
  { id: 'mcp-ecosystem', title: 'MCP Ecosystem Contract (V2.5 & V3.0)', path: 'docs/MCP_ECOSYSTEM.md' },
  { id: 'mcp-request-schema', title: 'MCP Request Schema (JSON)', path: 'docs/mcp-contract/mcp-request.schema.json' },
  { id: 'v3-language-guide', title: 'V3.0 Language & Architecture Guide', path: 'docs/V3_LANGUAGE_AND_ARCHITECTURE_GUIDE.md' },
  { id: 'agent-hub-v3-plan', title: 'V3.0 Agent Hub Plan', path: 'docs/AGENT_HUB_V3_PLAN.md' },
  { id: 'agent-hub-contract', title: 'Agent Hub V3.0 Contract (JSON)', path: 'docs/agent-hub/agent-hub-contract.json' },
  { id: 'pg-plugin-plan', title: 'PostgreSQL Plugin Ecosystem Plan', path: 'docs/PG_PLUGIN_ECOSYSTEM_PLAN.md' },
  { id: 'pg-manager-contract', title: 'PG Manager Plugin Contract (JSON)', path: 'docs/db-contract/pg-manager-contract.json' },
  { id: 'client-app-tutorials', title: 'Client App Integration Tutorials', path: 'docs/CLIENT_APP_TUTORIALS.md' },
  { id: 'multimedia-storage-guide', title: 'Multimedia Storage Guide', path: 'docs/MULTIMEDIA_STORAGE_GUIDE.md' },
  { id: 'media-contract', title: 'Multimedia Contract (JSON)', path: 'docs/media-contract/media-contract.json' },
  { id: 'agent-hub-compatibility', title: 'Agent Hub Compatibility Guide', path: 'docs/AGENT_HUB_COMPATIBILITY.md' },
  { id: 'project-manifest', title: 'Project Manifest (JSON)', path: 'project-manifest.json' },
];

export async function GET() {
  const docs = await Promise.all(
    DOC_FILES.map(async (entry) => {
      try {
        const content = await readFile(path.join(process.cwd(), entry.path), 'utf8');
        return { ...entry, content };
      } catch {
        return { ...entry, content: `# ${entry.title}\n\nFile not found.` };
      }
    })
  );

  return NextResponse.json({ docs });
}
