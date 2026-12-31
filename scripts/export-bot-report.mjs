import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPORT_ISSUE_TITLE = '[Bot Report] Automated CI & Security Summary';
export const REPORT_ISSUE_LABEL = 'bot-report';
export const MAX_ISSUE_BODY_CHARS = 60_000;
export const LOG_TAIL_LINES = 80;

const REDACTION_PATTERNS = [
  { re: /postgres(?:ql)?:\/\/[^\s'"`]+/gi, replacement: 'postgres://[REDACTED]' },
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1[REDACTED]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, replacement: '[REDACTED_GH_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: '[REDACTED_GH_PAT]' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[REDACTED_API_KEY]' },
  {
    re: /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)(?!\[REDACTED)[^\s'"`,;]+/gi,
    replacement: '$1[REDACTED]',
  },
];

export function redactText(input) {
  let out = String(input ?? '');
  for (const { re, replacement } of REDACTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function tailLines(text, maxLines = LOG_TAIL_LINES) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  // Drop trailing Post job cleanup noise so reports show the actual failing command/error.
  const cleanupIdx = lines.findIndex((line) => line.includes('Post job cleanup.'));
  const relevant = cleanupIdx > 0 ? lines.slice(0, cleanupIdx) : lines;
  let errorIdx = -1;
  for (let i = relevant.length - 1; i >= 0; i -= 1) {
    if (relevant[i].includes('##[error]')) {
      errorIdx = i;
      break;
    }
  }
  const slice =
    errorIdx !== -1
      ? relevant.slice(Math.max(0, errorIdx - Math.max(10, maxLines - 15)), Math.min(relevant.length, errorIdx + 15))
      : relevant.slice(-maxLines);
  return redactText(slice.join('\n').trim());
}

export function truncateBody(markdown, maxChars = MAX_ISSUE_BODY_CHARS) {
  if (markdown.length <= maxChars) return markdown;
  const suffix = '\n\n---\n_Report truncated to fit GitHub issue body limit. Check the workflow artifact for the full markdown._\n';
  return `${markdown.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

export function formatCodeScanningAlerts(alerts) {
  if (!Array.isArray(alerts)) {
    return '_Unable to read Code Scanning alerts (requires `security-events: read` and enabled Code Scanning)._';
  }
  if (alerts.length === 0) {
    return '_No open Code Scanning alerts._';
  }
  const rows = alerts.slice(0, 50).map((alert) => {
    const num = alert.number ?? '?';
    const sev = alert.rule?.security_severity_level || alert.rule?.severity || 'unknown';
    const tool = alert.tool?.name || 'scanner';
    const rule = alert.rule?.id || 'rule';
    const loc = alert.most_recent_instance?.location;
    const where = loc?.path ? `\`${loc.path}:${loc.start_line ?? 1}\`` : '_unknown location_';
    const msg = redactText((alert.most_recent_instance?.message?.text || alert.rule?.description || '').split('\n')[0]).slice(0, 180);
    return `- **#${num}** [${sev}] (${tool} / \`${rule}\`) — ${where}: ${msg}`;
  });
  const extra = alerts.length > 50 ? `\n\n_...and ${alerts.length - 50} more open alert(s)._` : '';
  return `${rows.join('\n')}${extra}`;
}

export function formatDependabotAlerts(alerts) {
  if (!Array.isArray(alerts)) {
    return '_Dependabot alerts unavailable via default workflow token. Enable Dependabot security updates or view the Security tab for package CVEs._';
  }
  if (alerts.length === 0) {
    return '_No open Dependabot alerts._';
  }
  const rows = alerts.slice(0, 50).map((alert) => {
    const num = alert.number ?? '?';
    const sev = alert.security_advisory?.severity || 'unknown';
    const pkg = alert.dependency?.package?.name || 'unknown-package';
    const eco = alert.dependency?.package?.ecosystem || 'ecosystem';
    const manifest = alert.dependency?.manifest_path || '';
    const patched = alert.security_vulnerability?.first_patched_version?.identifier || 'no patch yet';
    const summary = redactText(alert.security_advisory?.summary || '').slice(0, 160);
    return `- **#${num}** [${sev}] \`${pkg}\` (${eco}${manifest ? `, ${manifest}` : ''}) → fix: \`${patched}\` — ${summary}`;
  });
  const extra = alerts.length > 50 ? `\n\n_...and ${alerts.length - 50} more open alert(s)._` : '';
  return `${rows.join('\n')}${extra}`;
}

export function formatFailedRuns(failedRuns) {
  if (!Array.isArray(failedRuns) || failedRuns.length === 0) {
    return '_No failing workflows on the latest default-branch runs._';
  }
  return failedRuns
    .map((run) => {
      const header = `### ${redactText(run.name)} (\`${run.conclusion}\`)`;
      const meta = `- Run: ${run.html_url || ''}\n- Commit: \`${(run.head_sha || '').slice(0, 7)}\``;
      const jobs = Array.isArray(run.jobs) ? run.jobs : [];
      if (jobs.length === 0) {
        return `${header}\n${meta}\n- _No failed job details returned._`;
      }
      const jobBlocks = jobs.map((job) => {
        const steps = Array.isArray(job.failedSteps) && job.failedSteps.length > 0
          ? job.failedSteps.join(', ')
          : 'unknown step';
        const snippet = job.logTail
          ? `\n\n<details><summary>Log tail (${job.name})</summary>\n\n\`\`\`text\n${job.logTail}\n\`\`\`\n\n</details>`
          : '';
        const annotations = Array.isArray(job.annotations) && job.annotations.length > 0
          ? `\n${job.annotations.map((a) => `  - [${a.level}] \`${a.path}:${a.line}\` ${redactText(a.message).slice(0, 220)}`).join('\n')}`
          : '';
        return `- **${redactText(job.name)}** (failed at: ${redactText(steps)})${annotations}${snippet}`;
      });
      return `${header}\n${meta}\n${jobBlocks.join('\n')}`;
    })
    .join('\n\n');
}

export function buildReportMarkdown({
  repo,
  branch,
  generatedAt,
  failedRuns,
  codeScanningAlerts,
  dependabotAlerts,
  notes = [],
}) {
  const noteBlock = notes.length > 0
    ? `\n## Notes\n${notes.map((n) => `- ${redactText(n)}`).join('\n')}\n`
    : '';
  const body = [
    `# Automated Bot Report — \`${repo}\` (\`${branch}\`)`,
    '',
    `Updated: \`${generatedAt}\``,
    '',
    '> Secret Scanning alerts are **intentionally excluded** from this public report. Review Secret Scanning alerts privately in the GitHub Security tab.',
    '',
    '## Failing Workflows & Log Tails',
    formatFailedRuns(failedRuns),
    '',
    '## Code Scanning Alerts (CodeQL / AI Scan)',
    formatCodeScanningAlerts(codeScanningAlerts),
    '',
    '## Dependabot Dependency Alerts',
    formatDependabotAlerts(dependabotAlerts),
    noteBlock,
  ].join('\n');

  return truncateBody(body);
}

async function ghFetch(url, token, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
  const headers = {
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'servant-bot-report-exporter',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function ghJson(url, token) {
  const res = await ghFetch(url, token);
  if (!res.ok) {
    return { ok: false, status: res.status, data: null };
  }
  return { ok: true, status: res.status, data: await res.json() };
}

async function fetchJobLogTail(baseUrl, jobId, token) {
  try {
    const res = await ghFetch(`${baseUrl}/actions/jobs/${jobId}/logs`, token, {
      accept: 'application/vnd.github+json',
    });
    if (!res.ok) return '';
    const text = await res.text();
    return tailLines(text, LOG_TAIL_LINES);
  } catch {
    return '';
  }
}

async function fetchFailedRuns(baseUrl, branch, token, notes) {
  const res = await ghJson(`${baseUrl}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=30`, token);
  if (!res.ok || !Array.isArray(res.data?.workflow_runs)) {
    notes.push(`Could not list workflow runs (HTTP ${res.status}).`);
    return [];
  }
  // Keep only the latest completed run per workflow name so stale failures drop off automatically.
  const latestByWorkflow = new Map();
  for (const run of res.data.workflow_runs) {
    if (run.status !== 'completed') continue;
    if (run.name === 'Bot Report Exporter') continue;
    if (!latestByWorkflow.has(run.name)) {
      latestByWorkflow.set(run.name, run);
    }
  }

  const failing = [];
  for (const run of latestByWorkflow.values()) {
    if (run.conclusion !== 'failure' && run.conclusion !== 'timed_out') continue;
    const jobsRes = await ghJson(run.jobs_url, token);
    const failedJobs = [];
    if (jobsRes.ok && Array.isArray(jobsRes.data?.jobs)) {
      for (const job of jobsRes.data.jobs) {
        if (job.conclusion !== 'failure' && job.conclusion !== 'timed_out') continue;
        const failedSteps = (job.steps || [])
          .filter((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out')
          .map((s) => s.name);
        const logTail = await fetchJobLogTail(baseUrl, job.id, token);
        const annRes = await ghJson(`${baseUrl}/check-runs/${job.id}/annotations?per_page=10`, token);
        const annotations = annRes.ok && Array.isArray(annRes.data)
          ? annRes.data.map((a) => ({
              level: a.annotation_level || 'notice',
              path: a.path || '.github',
              line: a.start_line ?? 1,
              message: (a.message || '').split('\n')[0],
            }))
          : [];
        failedJobs.push({ name: job.name, failedSteps, logTail, annotations });
      }
    }
    failing.push({
      name: run.name,
      conclusion: run.conclusion,
      head_sha: run.head_sha,
      html_url: run.html_url,
      jobs: failedJobs,
    });
  }
  return failing;
}

async function upsertReportIssue(baseUrl, token, markdown, notes) {
  const listRes = await ghJson(
    `${baseUrl}/issues?state=open&labels=${encodeURIComponent(REPORT_ISSUE_LABEL)}&per_page=20`,
    token
  );
  let existing = null;
  if (listRes.ok && Array.isArray(listRes.data)) {
    existing = listRes.data.find((i) => !i.pull_request && i.title === REPORT_ISSUE_TITLE) || listRes.data.find((i) => !i.pull_request);
  }
  if (!existing) {
    const allRes = await ghJson(`${baseUrl}/issues?state=open&per_page=50`, token);
    if (allRes.ok && Array.isArray(allRes.data)) {
      existing = allRes.data.find((i) => !i.pull_request && i.title === REPORT_ISSUE_TITLE) || null;
    }
  }

  if (existing) {
    const patchRes = await ghFetch(`${baseUrl}/issues/${existing.number}`, token, {
      method: 'PATCH',
      body: { title: REPORT_ISSUE_TITLE, body: markdown },
    });
    if (!patchRes.ok) {
      notes.push(`Failed to update issue #${existing.number} (HTTP ${patchRes.status}).`);
      return null;
    }
    return existing.html_url;
  }

  // Try creating the label first; ignore errors if it already exists or permission is restricted.
  await ghFetch(`${baseUrl}/labels`, token, {
    method: 'POST',
    body: {
      name: REPORT_ISSUE_LABEL,
      color: 'd97706',
      description: 'Rolling automated CI & non-secret security bot report',
    },
  }).catch(() => {});

  const createRes = await ghFetch(`${baseUrl}/issues`, token, {
    method: 'POST',
    body: {
      title: REPORT_ISSUE_TITLE,
      body: markdown,
      labels: [REPORT_ISSUE_LABEL],
    },
  });
  if (!createRes.ok) {
    // Retry without labels in case label creation wasn't allowed.
    const fallbackRes = await ghFetch(`${baseUrl}/issues`, token, {
      method: 'POST',
      body: { title: REPORT_ISSUE_TITLE, body: markdown },
    });
    if (!fallbackRes.ok) {
      notes.push(`Failed to create bot report issue (HTTP ${fallbackRes.status}).`);
      return null;
    }
    const created = await fallbackRes.json();
    return created.html_url;
  }
  const created = await createRes.json();
  return created.html_url;
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY || '';
  const token = process.env.GITHUB_TOKEN || '';
  const branch = process.env.REPORT_BRANCH || 'main';
  const outPath = process.env.REPORT_OUT_PATH || 'bot-report.md';
  const updateIssue = process.env.UPDATE_ISSUE !== '0';

  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    console.error('GITHUB_REPOSITORY must be set to owner/repo');
    process.exit(1);
  }

  const baseUrl = `https://api.github.com/repos/${repo}`;
  const notes = [];

  const [failedRuns, codeScanRes, depRes] = await Promise.all([
    fetchFailedRuns(baseUrl, branch, token, notes),
    ghJson(`${baseUrl}/code-scanning/alerts?state=open&per_page=100`, token),
    ghJson(`${baseUrl}/dependabot/alerts?state=open&per_page=100`, token),
  ]);

  const codeScanningAlerts = codeScanRes.ok ? codeScanRes.data : null;
  if (!codeScanRes.ok) {
    notes.push(`Code Scanning API returned HTTP ${codeScanRes.status}.`);
  }

  const dependabotAlerts = depRes.ok ? depRes.data : null;
  if (!depRes.ok) {
    notes.push(`Dependabot Alerts API returned HTTP ${depRes.status} (expected when using default GITHUB_TOKEN).`);
  }

  const markdown = buildReportMarkdown({
    repo,
    branch,
    generatedAt: new Date().toISOString(),
    failedRuns,
    codeScanningAlerts,
    dependabotAlerts,
    notes,
  });

  fs.writeFileSync(outPath, markdown, 'utf8');
  console.log(`Wrote ${outPath} (${markdown.length} chars)`);

  if (updateIssue && token) {
    const issueUrl = await upsertReportIssue(baseUrl, token, markdown, notes);
    if (issueUrl) {
      console.log(`Updated rolling report issue: ${issueUrl}`);
    } else if (notes.length > 0) {
      console.warn(notes.join('\n'));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(redactText(err?.stack || err?.message || err));
    process.exit(1);
  });
}
