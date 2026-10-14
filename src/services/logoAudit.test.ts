/**
 * @file logoAudit.test.ts
 * Structural audit: every logo renders through the shared Logo component
 * (plain artwork, no glow/shadow), using the ODAK logo asset.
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
  // Raw <img> is reserved for the shared Logo component — except user
  // profile avatars (dynamic avatarUrl/profileAvatar sources), which are
  // personal photos, never brand marks.
  const rawImgs = files.filter((f) => {
    const rel = path.relative(SRC, f).replace(/\\/g, '/');
    if (rel === 'components/layout/Logo.tsx') return false;
    const lines = fs.readFileSync(f, 'utf-8').split('\n');
    return lines.some((line, i) => {
      if (!/<img[\s>]/.test(line)) return false;
      const context = lines.slice(Math.max(0, i - 2), i + 1).join('\n');
      return !/avatarUrl|profileAvatar|avatar/i.test(context);
    });
  });
  check(
    'Every rendered logo uses the shared Logo component',
    rawImgs.length === 0,
    rawImgs.map((f) => path.relative(SRC, f)).join(', ')
  );

  const css = readRel('index.css');
  check(
    'No glow, shadow, or decorative logo styles remain',
    !css.includes('.odak-logo-glow') &&
      !css.includes('.odak-logo-glow-subtle') &&
      !css.includes('.odak-logo-ambient-glow') &&
      !css.includes('--odak-glow-red') &&
      !css.includes('--odak-glow-amber'),
    'glow styling still defined'
  );
  check('Shared logo wrap class defined once', (css.match(/\.odak-logo-wrap\s*\{/g) || []).length === 1);

  // The session-verification loader is intentionally logoless (spinner
  // only), so App.tsx carries no Logo placement.
  const placements: Array<{ file: string; min: number }> = [
    { file: 'components/layout/Sidebar.tsx', min: 1 },
    { file: 'components/layout/MorePage.tsx', min: 1 },
    { file: 'components/auth/LoginView.tsx', min: 1 },
  ];
  let placementsOk = true;
  for (const p of placements) {
    const text = readRel(p.file);
    const uses = (text.match(/<Logo[\s/>]/g) || []).length;
    if (uses < p.min) placementsOk = false;
  }
  check('Logo placements covered (sidebar, more, login)', placementsOk);
  check(
    'Session loader shows no logo (spinner only)',
    !/<Logo[\s/>]/.test(readRel('App.tsx'))
  );

  // All brand marks use the ODAK logo asset with no decorative effect.
  const sidebarSrc = readRel('components/layout/Sidebar.tsx');
  check(
    'Sidebar uses the logo asset without glow props',
    !sidebarSrc.includes('glow=') && sidebarSrc.includes('<Logo')
  );

  return { passed, failed, logs };
}
