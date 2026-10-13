/**
 * @file jsxImportAudit.test.ts
 * Regression test for the production `Filter is not defined` crash.
 * The project's tsc setup does not flag unresolved capitalized JSX tags,
 * and esbuild strips types without checking them — so this structural audit
 * verifies every capitalized JSX tag resolves to an import or a local
 * definition in the same file.
 */
import fs from 'fs';
import path from 'path';

export interface JsxAuditSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const SRC = path.resolve(process.cwd(), 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'server') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function definedNames(source: string): Set<string> {
  const names = new Set<string>();
  // Named + default + namespace imports.
  const importRe = /import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?(?:\s*as\s+(\w+))?\s*from\s*['"][^'"]+['"]/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(source)) !== null) {
    if (m[1]) names.add(m[1]);
    if (m[2]) {
      for (const part of m[2].split(',')) {
        const alias = part.trim().split(/\s+as\s+/);
        names.add((alias[1] || alias[0]).trim());
      }
    }
    if (m[3]) names.add(m[3]);
  }
  // Local value definitions usable as components.
  const defRe = /(?:function|const|let|var|class|enum)\s+([A-Z][A-Za-z0-9_]*)/g;
  while ((m = defRe.exec(source)) !== null) {
    names.add(m[1]);
  }
  return names;
}

export function runJsxImportAuditTests(): JsxAuditSummary {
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
    logs.push('SKIP: JSX audit (src directory not found from cwd)');
    return { passed, failed, logs };
  }

  const files = walk(SRC);
  const problems: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf-8');
    const defined = definedNames(text);
    // `<` not preceded by an identifier char: excludes generics like FC<Props>.
    const tagRe = /(?<![A-Za-z0-9_])<([A-Z][A-Za-z0-9_]*)\b/g;
    let tag: RegExpExecArray | null;
    const seen = new Set<string>();
    while ((tag = tagRe.exec(text)) !== null) {
      const name = tag[1];
      if (seen.has(name)) continue;
      seen.add(name);
      if (!defined.has(name)) {
        problems.push(`${path.relative(SRC, file).replace(/\\/g, '/')}: <${name}>`);
      }
    }
  }
  check(
    'Every capitalized JSX tag resolves to an import or local definition',
    problems.length === 0,
    problems.slice(0, 10).join('; ')
  );

  return { passed, failed, logs };
}
