import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const FORBIDDEN_RUNTIME_FILES = [
  'src/lib/llm.ts',
  'src/lib/inbox-triage.ts',
  'src/lib/site-review.ts',
  'src/lib/agent-ops/inbox-safety.ts',
  'src/lib/agent-ops/workflows/email.ts',
  'src/lib/agent-ops/workflows/weekly-review.ts',
];
const FORBIDDEN_RUNTIME_MARKERS = [
  '@anthropic-ai/sdk',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'QUAY_LLM_API_KEY',
  'QUAY_LLM_BASE_URL',
  'QUAY_FAST_MODEL',
  'INBOX_TRIAGE_API_KEY',
  'INBOX_TRIAGE_BASE_URL',
  'INBOX_TRIAGE_MODEL',
  'EMAIL_AGENT_MODEL',
  'SITE_REVIEW_MODEL',
  'inbox.thread.triaged',
  'review.weekly.completed',
];

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(path));
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      files.push(path);
    }
  }
  return files;
}

describe('Arcops runtime intelligence boundary', () => {
  it('ships no in-process LLM dependency or retired workflow module', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@anthropic-ai/sdk']).toBeUndefined();
    for (const file of FORBIDDEN_RUNTIME_FILES) {
      expect(existsSync(join(ROOT, file))).toBe(false);
    }
  });

  it('contains no model credentials or retired intelligent events in runtime source', () => {
    const violations: string[] = [];
    for (const file of sourceFiles(join(ROOT, 'src'))) {
      const source = readFileSync(file, 'utf8');
      for (const marker of FORBIDDEN_RUNTIME_MARKERS) {
        if (source.includes(marker)) {
          violations.push(`${file.replace(`${ROOT}/`, '')}: ${marker}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('confines stateless Gemini Decision 2 calls to src/lib/inbox-decision.ts with timeout', () => {
    const allowedRel = 'src/lib/inbox-decision.ts';
    const violations: string[] = [];
    for (const file of sourceFiles(join(ROOT, 'src'))) {
      const rel = file.replace(`${ROOT}/`, '');
      const source = readFileSync(file, 'utf8');
      if (rel !== allowedRel && source.includes('generativelanguage.googleapis.com')) {
        violations.push(`${rel}: generativelanguage.googleapis.com`);
      }
      if (rel !== allowedRel && source.includes('GEMINI_DECISION_API_KEY')) {
        violations.push(`${rel}: GEMINI_DECISION_API_KEY`);
      }
    }
    expect(violations).toEqual([]);
    const clientSource = readFileSync(join(ROOT, allowedRel), 'utf8');
    expect(clientSource).toContain('AbortSignal.timeout(');
    expect(clientSource).toContain('v1beta/decisions');
    expect(clientSource).toContain('gemini-decision-2');
  });
});
