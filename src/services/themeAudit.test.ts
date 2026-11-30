/**
 * @file themeAudit.test.ts
 * Source-level regression checks for the Settings-only theme system.
 * (No headless browser here: these guard the rules that produce the
 * visual behavior; screenshots remain a manual step.)
 */
import fs from 'fs';
import path from 'path';

export interface ThemeAuditSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const SRC = path.resolve(process.cwd(), 'src');
const ROOT = path.resolve(process.cwd());

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf-8');
}

export function runThemeAuditTests(): ThemeAuditSummary {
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
    logs.push('SKIP: theme audit (src directory not found from cwd)');
    return { passed, failed, logs };
  }

  const css = readSrc('index.css');
  const settings = readSrc('components/settings/SettingsView.tsx');
  const app = readSrc('App.tsx');
  const storage = readSrc('services/storage.ts');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');

  // Weighting controls are gone; engine defaults persist elsewhere.
  check(
    'Weighting sliders/checkbox removed from Settings',
    !/weightSameTeacher|weightUsualTime|weightEarliest|weightMandatoryTeacher|preferSameTeacherWeight|matchUsualTimeWeight|earliestDateWeight|isTeacherMandatory/.test(
      settings
    )
  );
  check(
    'Scheduling engine defaults untouched',
    /DEFAULT_SCHEDULING_CONFIG/.test(
      readSrc('services/schedulingEngine.ts')
    ) && /schedulingConfig/.test(app)
  );

  // Theme switch lives in Settings only.
  check(
    'Theme toggle rendered in Settings',
    /onThemeChange|themeDark|themeLight/.test(settings)
  );
  check(
    'No theme toggle in global header',
    !/data-theme|setTheme|onThemeChange/.test(readSrc('components/layout/Header.tsx'))
  );

  // Persistence + flash-free init.
  check(
    'Theme persisted via existing preference storage',
    /getTheme|setTheme/.test(storage) && /AppState\.(getTheme|setTheme)/.test(app)
  );
  check(
    'Pre-paint theme init in index.html (no theme flash)',
    /odak_rattrapage_theme/.test(indexHtml) && /dataset\.theme/.test(indexHtml)
  );
  check(
    'Theme applied to document root on change',
    /document\.documentElement\.dataset\.theme/.test(app)
  );

  // Light-mode token coverage for every major surface family.
  const needed = [
    '.bg-\\[\\#0B0B0D\\]',
    '.bg-\\[\\#08080A\\]',
    '.bg-neutral-950',
    '.bg-neutral-900',
    '.bg-neutral-800',
    '.bg-black\\/60',
    '.bg-white\\/5',
    '.bg-white\\/10',
    '.border-white\\/10',
    '.divide-white\\/10',
    '.border-neutral-800',
    '.border-neutral-700',
    '.text-white',
    '.text-neutral-100',
    '.text-neutral-200',
    '.text-neutral-300',
    '.text-neutral-400',
    '.text-neutral-500',
    '.odak-glass',
    '.odak-stage',
    '.odak-sidebar',
    '.odak-sidebar-active',
  ];
  const missing = needed.filter((sel) => !css.includes(`html[data-theme="light"] ${sel}`));
  check('Light tokens cover all major surface/text families', missing.length === 0, missing.join(', '));

  // Chart theming via variables, consumed by the dashboard chart.
  check(
    'Chart CSS variables defined for both themes',
    /--chart-grid/.test(css) &&
      /--chart-tip-bg/.test(css) &&
      /--chart-tip-shadow/.test(css) &&
      /html\[data-theme="light"\][\s\S]*--chart-tick/.test(css)
  );
  check(
    'Dashboard chart reads theme variables, not hardcoded dark colors',
    /var\(--chart-grid\)/.test(readSrc('components/dashboard/DashboardView.tsx')) &&
      /var\(--chart-tip-bg\)/.test(readSrc('components/dashboard/DashboardView.tsx')) &&
      /var\(--chart-tip-shadow\)/.test(readSrc('components/dashboard/DashboardView.tsx'))
  );

  // Strict light-mode elevation & surface isolation (dark mode untouched).
  const lightElevationNeeded = [
    '.odak-liquid-host',
    '.odak-segmented-track',
    '.odak-segmented-active',
    '.odak-level-track',
    '.odak-level-all-active',
    '.bg-black\\/50',
    '.bg-black\\/40',
    '.bg-black\\/30',
    '.bg-\\[\\#141418\\]',
    '.bg-white\\/15',
    '.border-white\\/15',
    '.shadow-lg',
    '.shadow-2xl',
    '.text-red-300',
  ];
  const missingLightElevation = lightElevationNeeded.filter(
    (sel) => !css.includes(`html[data-theme="light"] ${sel}`)
  );
  check(
    'Light mode isolates LiquidGlass, segmented tracks, dark overlays, and subtle shadows',
    missingLightElevation.length === 0,
    missingLightElevation.join(', ')
  );
  check(
    'Light mode defines subtle card & popover shadow tokens without touching :root dark mode',
    /html\[data-theme="light"\][\s\S]*--shadow-card:\s*0 1px 2px rgba\(15, 23, 42, 0\.04\), 0 1px 3px rgba\(15, 23, 42, 0\.03\)/.test(css) &&
      /html\[data-theme="light"\][\s\S]*--shadow-popover:\s*0 4px 12px rgba\(15, 23, 42, 0\.06\)/.test(css) &&
      /:root\s*\{[\s\S]*--chart-tip-shadow:\s*0 10px 25px rgba\(0, 0, 0, 0\.5\)/.test(css) &&
      /\.odak-stage\s*\{\s*position:\s*relative;\s*background-color:\s*#08080a;/m.test(css)
  );

  // Sidebar geometry + logo untouched by the theme work.
  check(
    'Sidebar active radius still comes from the element class',
    !/border-radius/.test(
      (css.match(/\.odak-sidebar-active\s*\{[^}]*\}/g) || []).join('')
    )
  );

  return { passed, failed, logs };
}
