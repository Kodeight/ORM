/**
 * @file logoAudit.test.ts
 * Structural audit: every logo rendered in the app must go through the
 * shared Logo component (single glow definition), and no legacy glow
 * classes may remain referenced.
 */
import fs from 'fs';
import path from 'path';

export interface LogoAuditSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const SRC = path.resolve(process.cwd(), 'src');

function readRel(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf-8');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'server') continue;
      walk(full, out);
    } else if (/\.(tsx|ts)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function runLogoAuditTests(): LogoAuditSummary {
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
    logs.push('SKIP: logo audit (src directory not found from cwd)');
    return { passed, failed, logs };
  }

  const files = walk(SRC);
  const rawImgs = files.filter((f) => {
    const rel = path.relative(SRC, f).replace(/\\/g, '/');
    if (rel === 'components/layout/Logo.tsx') return false;
    const text = fs.readFileSync(f, 'utf-8');
    return /<img[\s>]/.test(text);
  });
  check(
    'Every rendered logo uses the shared Logo component',
    rawImgs.length === 0,
    rawImgs.map((f) => path.relative(SRC, f)).join(', ')
  );

  const css = readRel('index.css');
  check(
    'Single glow definition (no legacy glow classes)',
    !css.includes('.odak-logo-glow-subtle') && !css.includes('.odak-logo-ambient-glow'),
    'legacy class still defined'
  );
  check('Shared glow class defined once', (css.match(/\.odak-logo-glow\s*\{/g) || []).length === 1);
  check(
    'Glow fades inside its own box',
    css.includes('closest-side') && /transparent\s+([789]\d)%/.test(css)
  );
  check('Glow tokens centralized', css.includes('--odak-glow-red') && css.includes('--odak-glow-amber'));

  const placements: Array<{ file: string; min: number }> = [
    { file: 'components/layout/Sidebar.tsx', min: 1 },
    { file: 'components/layout/MorePage.tsx', min: 1 },
    { file: 'components/auth/LoginView.tsx', min: 1 },
    { file: 'App.tsx', min: 1 },
  ];
  let placementsOk = true;
  for (const p of placements) {
    const text = readRel(p.file);
    const uses = (text.match(/<Logo[\s/>]/g) || []).length;
    if (uses < p.min) placementsOk = false;
  }
  check('Logo placements covered (sidebar, more, login, loader)', placementsOk);

  // Sidebar uses the existing favicon asset with no decorative effect.
  const sidebarSrc = readRel('components/layout/Sidebar.tsx');
  check(
    'Sidebar uses the existing favicon without glow',
    sidebarSrc.includes('src="/favicon.png"') && sidebarSrc.includes('glow={false}')
  );

  return { passed, failed, logs };
}
