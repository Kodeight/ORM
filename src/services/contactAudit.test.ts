/**
 * @file contactAudit.test.ts
 * Structural audit: ORM never operates a student-contact workflow.
 * Scans client source (excluding tests, fixtures, and example templates)
 * for contact-queue builders, messaging templates, contact-queue wording,
 * and hardcoded teacher identities in production code paths.
 */
import fs from 'fs';
import path from 'path';

export interface ContactAuditSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const SRC = path.resolve(process.cwd(), 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.(tsx|ts)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** Files where example/fixture teacher names are legitimate content. */
function isFixtureFile(rel: string): boolean {
  return (
    rel === 'services/mockData.ts' ||
    rel === 'services/timetableParser.ts' ||
    rel.startsWith('i18n/')
  );
}

export function runContactAuditTests(): ContactAuditSummary {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function check(name: string, cond: boolean, detail = '') {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  }

  if (!fs.existsSync(SRC)) {
    logs.push('SKIP: contact audit (src directory not found from cwd)');
    return { passed, failed, logs };
  }

  const files = walk(SRC);
  const hits: Record<string, string[]> = {};
  const scan = (re: RegExp, label: string) => {
    hits[label] = [];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf-8');
      if (re.test(text)) {
        hits[label].push(path.relative(SRC, f).replace(/\\/g, '/'));
      }
    }
  };

  scan(/buildContactQueue|ContactQueueItem/, 'queue');
  scan(/TelegramTemplate|DEFAULT_TELEGRAM_TEMPLATES/, 'templates');
  scan(/file de contact|File de contact/, 'wording');

  check(
    'No contact-queue builder remains in source',
    hits.queue.length === 0,
    hits.queue.join(', ')
  );
  check(
    'No student-messaging template system remains in source',
    hits.templates.length === 0,
    hits.templates.join(', ')
  );
  check(
    'No contact-queue wording remains in source',
    hits.wording.length === 0,
    hits.wording.join(', ')
  );

  // AI provider identifiers must never render in components.
  const leaked = files.filter((f) => {
    const rel = path.relative(SRC, f).replace(/\\/g, '/');
    if (!rel.endsWith('.tsx')) return false;
    const text = fs.readFileSync(f, 'utf-8');
    return /aiAnalysis\.model|gemini-[\w.]+|Gemini API|GEMINI_API_KEY/.test(text);
  });
  check(
    'No AI provider/model identifiers render in components',
    leaked.length === 0,
    leaked.map((f) => path.relative(SRC, f).replace(/\\/g, '/')).join(', ')
  );

  // Decorative sparkle icons must not remain in request/dashboard UI.
  const sparkles = files.filter((f) => {
    const rel = path.relative(SRC, f).replace(/\\/g, '/');
    if (!rel.endsWith('.tsx')) return false;
    if (rel.endsWith('.test.ts')) return false;
    const text = fs.readFileSync(f, 'utf-8');
    return /Sparkles/.test(text);
  });
  check(
    'No decorative sparkle icons remain in UI components',
    sparkles.length === 0,
    sparkles.map((f) => path.relative(SRC, f).replace(/\\/g, '/')).join(', ')
  );

  // Hardcoded fabrication signatures are allowed ONLY as detection constants
  // (FABRICATED_*) for the legacy repair scanner — never as assigned values.
  // Comments are stripped before matching.
  const invented = files.filter((f) => {
    const rel = path.relative(SRC, f).replace(/\\/g, '/');
    if (isFixtureFile(rel)) return false;
    const lines = fs.readFileSync(f, 'utf-8').split(/\r?\n/);
    return lines.some((line) => {
      const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
      if (!/t-weber|Herr Lukas Weber|Enseignant ODAK/.test(code)) return false;
      if (/FABRICATED_/.test(code)) return false;
      return true;
    });
  });
  check(
    'No hardcoded teacher identity in production code paths',
    invented.length === 0,
    invented.map((f) => path.relative(SRC, f).replace(/\\/g, '/')).join(', ')
  );

  return { passed, failed, logs };
}
