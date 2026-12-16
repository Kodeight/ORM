/**
 * @file mobileLayout.test.ts
 * Source-level regression checks for the mobile/PWA layout contract.
 * (No headless browser here: these guard the rules that produce the
 * visual behavior; device screenshots remain a manual step.)
 */
import fs from 'fs';
import path from 'path';

export interface MobileLayoutSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const SRC = path.resolve(process.cwd(), 'src');

function readRel(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf-8');
}

export function runMobileLayoutTests(): MobileLayoutSummary {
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
    logs.push('SKIP: mobile layout audit (src directory not found from cwd)');
    return { passed, failed, logs };
  }

  const header = readRel('components/layout/Header.tsx');
  const css = readRel('index.css');
  const app = readRel('App.tsx');
  const mobileNav = readRel('components/layout/MobileNav.tsx');
  const more = readRel('components/layout/MorePage.tsx');

  const chatArchive = readRel('components/ai/ChatArchiveSidebar.tsx');
  const voiceMode = readRel('components/ai/VoiceModeView.tsx');

  // 1. Safe area applied once, in a layer that beats utilities, standalone only,
  // with dedicated device-height tiers (SE, Notch, iPhone 15, Large Notch, Pro Max).
  check(
    'Safe-area rule lives in utilities layer for standalone mobile PWAs with dedicated device-height tiers (including iPhone 15 and Pro Max)',
    css.includes('@layer utilities') &&
      css.includes('@media (display-mode: standalone)') &&
      css.includes('and (max-width: 1023px) and (max-height: 749px)') &&
      css.includes('and (min-height: 750px) and (max-height: 848px)') &&
      css.includes('and (min-height: 849px) and (max-height: 889px)') &&
      css.includes('and (min-height: 890px) and (max-height: 927px)') &&
      css.includes('and (min-height: 928px)') &&
      css.includes('.pwa-header-safe') &&
      css.includes('env(safe-area-inset-top)'),
    'pwa-header-safe device-height rules missing or misplaced'
  );
  check(
    'Header, ORM chat header, and archive drawer header carry pwa-header-safe',
    header.includes('pwa-header-safe') &&
      readRel('components/ai/ORMAgentChat.tsx').includes('pwa-header-safe') &&
      chatArchive.includes('pwa-header-safe')
  );

  // 2. Mobile two-row header; desktop row intact.
  check('Mobile second header row exists below sm', header.includes('sm:hidden'));
  check('Desktop selector row hidden on phones', header.includes('hidden sm:'));
  check('Session selector is full-width on phones', header.includes('fullWidth'));

  // 2b. Desktop uses bespoke popover dropdown; mobile retains compact SessionPill.
  const scrollContainMatch = css.match(/\.odak-scroll-contain\s*\{([^}]*)\}/);
  const sessionMenuMatch = css.match(/\.odak-session-menu\s*\{([^}]*)\}/);
  check(
    'Desktop uses DesktopSessionDropdown in desktop header slot while keeping mobile SessionPill',
    header.includes('DesktopSessionDropdown') &&
      header.includes('odak-session-trigger') &&
      css.includes('.odak-session-menu') &&
      css.includes('html[data-theme="light"] .odak-session-menu') &&
      Boolean(sessionMenuMatch && /position\s*:\s*fixed/.test(sessionMenuMatch[1])) &&
      Boolean(scrollContainMatch && !/position\s*:\s*relative/.test(scrollContainMatch[1]))
  );

  const agentChat = readRel('components/ai/ORMAgentChat.tsx');
  const botAvatarSlice = agentChat.slice(
    agentChat.indexOf('const renderBotAvatar'),
    agentChat.indexOf('const headerBtnClass')
  );
  const chatHeaderSlice = agentChat.slice(
    agentChat.indexOf('{/* Header Bar */}'),
    agentChat.indexOf('{/* Main Content Area:')
  );
  check(
    'ORM chat header buttons and ORM icon have no resting background fill or border',
    agentChat.includes("const headerBtnClass =\n    'w-9 h-9 rounded-xl bg-transparent border-0") &&
      botAvatarSlice.includes("'w-12 h-12 bg-transparent border-0'") &&
      botAvatarSlice.includes("'w-8 h-8 bg-transparent border-0'") &&
      !botAvatarSlice.includes('bg-white/') &&
      !botAvatarSlice.includes('border border-white') &&
      !chatHeaderSlice.includes('bg-white/[0.06]') &&
      !chatHeaderSlice.includes('bg-red-600/25') &&
      !chatHeaderSlice.includes('renderBotAvatar') &&
      !agentChat.includes('ring-1 ring-white/10') &&
      voiceMode.includes('w-13 h-13 rounded-full border-0') &&
      !voiceMode.includes('justify-end px-4 pt-3 pb-2')
  );
  check(
    'Bottom nav is a fixed rounded capsule with minimal bottom offset, gradient backdrop, chatbot.png, and MorePage link',
    mobileNav.includes('h-14') &&
      mobileNav.includes('fixed') &&
      mobileNav.includes('bottom-2.5') &&
      mobileNav.includes('inset-x-3') &&
      mobileNav.includes('rounded-full') &&
      mobileNav.includes('grid-cols-5') &&
      mobileNav.includes('onToggleAgent') &&
      mobileNav.includes('/chatbot.png') &&
      mobileNav.includes('odak-mobile-nav-gradient') &&
      mobileNav.includes('pointer-events-none') &&
      mobileNav.includes('LayoutGrid') &&
      mobileNav.includes("pathForSection('more')") &&
      more.includes("'slots'")
  );
  check(
    'Chatbot launcher is icon-only (transparent background, larger icon inside mobile navbar and bigger on desktop)',
    mobileNav.includes('bg-transparent') &&
      mobileNav.includes('w-11 h-11') &&
      mobileNav.includes('/chatbot.png') &&
      !mobileNav.includes('odak-ai-trigger') &&
      agentChat.includes('bg-transparent') &&
      agentChat.includes('w-14 h-14') &&
      agentChat.includes('/chatbot.png') &&
      !agentChat.includes('odak-ai-trigger') &&
      !css.includes('.odak-ai-trigger')
  );
  check(
    'Main content clears capsule nav with minimal padding while desktop stays intact',
    app.includes('pb-[4.5rem]') &&
      app.includes('pb-[4.75rem]') &&
      app.includes('lg:pb-8') &&
      app.includes('lg:pb-0')
  );

  // 4. Full-bleed viewport shell (min-h-lvh document flow on mobile avoids iOS
  // standalone fixed-layer gray snapshot / 34px bottom clipping; desktop keeps lg:fixed lg:inset-0).
  check(
    'Shell uses full-bleed min-h-lvh on mobile and lg:fixed lg:inset-0 on desktop without 100dvh clipping',
    app.includes('min-h-lvh') &&
      app.includes('lg:fixed lg:inset-0') &&
      !app.includes("height: '100dvh'")
  );

  // 4b. PWA bottom gap regression: system-painted safe area + nav paint the
  // exact shell colour. History: the shell moved to #08080A while theme-color
  // and the manifest stayed #111111 → a visibly different strip.
  const indexHtmlPath = path.resolve(process.cwd(), 'index.html');
  const manifestPath = path.resolve(process.cwd(), 'public', 'manifest.json');
  if (fs.existsSync(indexHtmlPath) && fs.existsSync(manifestPath)) {
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf-8');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    check('PWA theme-color matches the dark shell', indexHtml.includes('content="#08080A"'));
    check(
      'Manifest background/theme colors match the shell',
      manifest.background_color === '#08080A' && manifest.theme_color === '#08080A'
    );
    check(
      'Bottom nav uses the approved dark ORM surface colour',
      mobileNav.includes('bg-[#0B0B0D]') && mobileNav.includes('odak-mobile-capsule')
    );
    check(
      'Root background fills the viewport with the shell colour',
      css.includes('#root') && css.includes('background-color: #08080a')
    );
  }

  // 5. More page: touch targets, account section, no desktop sidebar.
  check('More rows meet touch minimums', more.includes('min-h-[60px]'));
  check('Logout meets touch minimums', more.includes('min-h-[54px]'));
  check(
    'More never touches desktop sidebar',
    !more.includes('<Sidebar') && !more.includes('drawer') && !more.includes('onToggleCollapsed')
  );

  // 6. Desktop protections: sidebar + desktop header rules intact.
  const sidebar = readRel('components/layout/Sidebar.tsx');
  check('Desktop sidebar behavior intact', sidebar.includes('odak-sidebar') && sidebar.includes('onToggleCollapsed'));
  check('Desktop header keeps lg padding rule', header.includes('lg:py-4'));

  // 7. Mobile dropdown triggers: comfortable touch targets scoped to
  // max-sm only — desktop spacing, dimensions, and colors untouched.
  const requests = readRel('components/requests/RequestsView.tsx');
  const dashboard = readRel('components/dashboard/DashboardView.tsx');
  const countTouch = (text: string) => (text.match(/max-sm:min-h-\[48px\]/g) || []).length;
  const touchTotal = countTouch(requests) + countTouch(dashboard);
  check(
    'Mobile filter dropdowns meet 48px touch minimums via max-sm overrides',
    touchTotal >= 6,
    `${touchTotal} max-sm:min-h-[48px] overrides found`
  );
  check(
    'Mobile session selector stays compact (no min-h override)',
    !/max-sm:min-h/.test(header) && !/max-sm:py-2\b/.test(header),
    'session pill enlarged'
  );
  check(
    'Filter dropdowns gain mobile padding without touching desktop',
    requests.includes('max-sm:px-3.5') && requests.includes('max-sm:text-[13px]')
  );
  check(
    'Desktop select padding untouched (only max-sm: overrides added)',
    !/(?<!max-)sm:min-h/.test(requests) && !/(?<!max-)sm:min-h/.test(dashboard),
    'desktop sizing altered'
  );
  check(
    'Dropdown labels truncate instead of overflowing',
    requests.includes('truncate') && header.includes('truncate')
  );

  // 8. Dashboard mobile filter layout: compact two-column grid (Level left,
  // Teacher right) below sm, preserving desktop hidden sm:flex bar untouched.
  const mobileDashIdx = dashboard.indexOf('sm:hidden p-2.5');
  const desktopDashIdx = dashboard.indexOf('hidden sm:flex flex-wrap items-center justify-between gap-3 p-2.5');
  const mobileDashSlice =
    mobileDashIdx !== -1 && desktopDashIdx > mobileDashIdx
      ? dashboard.slice(mobileDashIdx, desktopDashIdx)
      : '';
  check(
    'Dashboard splits mobile two-column filter bar (sm:hidden) from untouched desktop bar (hidden sm:flex)',
    mobileDashIdx !== -1 && desktopDashIdx > mobileDashIdx,
    'missing dedicated mobile/desktop filter split'
  );
  check(
    'Dashboard mobile filter uses bounded minmax grid columns (level left, teacher right) with aligned labels',
    mobileDashSlice.includes('grid-cols-[minmax(0,1.48fr)_minmax(0,1fr)]') &&
      mobileDashSlice.includes('min-[410px]:grid-cols-[minmax(0,1.36fr)_minmax(0,1fr)]') &&
      mobileDashSlice.includes('min-h-[18px]') &&
      mobileDashSlice.includes('max-[409px]:hidden')
  );
  check(
    'Dashboard mobile level track fits all 5 options without horizontal scrolling and keeps ORM red active styling',
    mobileDashSlice.includes('odak-level-track') &&
      mobileDashSlice.includes('grid-cols-[1.28fr_repeat(4,1fr)]') &&
      mobileDashSlice.includes('SUPPORTED_DASHBOARD_LEVELS.map') &&
      mobileDashSlice.includes('whitespace-nowrap') &&
      mobileDashSlice.includes('bg-red-600 text-white') &&
      !mobileDashSlice.includes('overflow-x-auto')
  );
  check(
    'Dashboard mobile teacher select prevents column blowout via min-w-0, truncate, h-[44px], and compact chevron insets',
    mobileDashSlice.includes('odak-select-compact-mobile') &&
      mobileDashSlice.includes('w-full min-w-0 max-w-full h-[44px]') &&
      mobileDashSlice.includes('truncate') &&
      css.includes('.odak-select.odak-select-compact-mobile')
  );

  // 9. Mobile bottom navbar: no curved red outline; active=red, inactive=white (+ light-mode slate).
  check(
    'Mobile bottom navbar has no red curved SVG outline and keeps clean active/inactive icon colors',
    !mobileNav.includes('contourPath') &&
      !mobileNav.includes('odak-mobile-curve-mask') &&
      !css.includes('odak-mobile-curve-mask') &&
      mobileNav.includes('text-red-500 scale-110') &&
      mobileNav.includes('text-white odak-mobile-nav-icon-idle') &&
      css.includes('html[data-theme="light"] .odak-mobile-capsule .odak-mobile-nav-icon-idle') &&
      css.includes('#334155')
  );

  // 10. TimetableView mobile date inputs stack cleanly without horizontal squishing + format {Level}{Group}.
  const timetable = readRel('components/timetable/TimetableView.tsx');
  check(
    'TimetableView stacks mobile DATES inputs vertically with full-width 44px touch targets',
    timetable.includes('grid-cols-1 gap-2 w-full min-w-0 sm:flex') &&
      !timetable.includes('min-[360px]:grid-cols-2') &&
      timetable.includes('id="planning-date-from"') &&
      timetable.includes('id="planning-date-to"') &&
      timetable.includes('h-11') &&
      timetable.includes('formatGroupWithLevel(')
  );

  // 11. MakeUpSlotsView renders ALL sessionPlanning rows sorted chronologically with {Level}{Group}.
  const makeUpSlots = readRel('components/timetable/MakeUpSlotsView.tsx');
  check(
    'MakeUpSlotsView displays all sessionPlanning lessons unfiltered by default without slice truncation',
    makeUpSlots.includes('filteredPlanningLessons') &&
      makeUpSlots.includes('sessionPlanning') &&
      !makeUpSlots.includes('sessionPlanning.slice(') &&
      !makeUpSlots.includes('filteredPlanningLessons.slice(') &&
      makeUpSlots.includes('formatGroupWithLevel(') &&
      makeUpSlots.includes('FILTER_STORAGE_KEYS.slots')
  );

  // 12. iOS/PWA gray screen resume fix & tight standalone bottom spacing.
  const mainTsx = readRel('main.tsx');
  const indexHtmlContent = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf-8') : '';
  const viteConfigPath = path.resolve(process.cwd(), 'vite.config.ts');
  const viteConfigContent = fs.existsSync(viteConfigPath) ? fs.readFileSync(viteConfigPath, 'utf-8') : '';
  const rootCssBlock = (css.match(/#root\s*\{([^}]*)\}/) || [])[1] || '';
  const htmlBodyCssBlock = (css.match(/html,\s*body\s*\{([^}]*)\}/) || [])[1] || '';
  check(
    'iOS/PWA surfaces stay opaque (no standalone backdrop-filter gray snapshot), span 100lvh, and tighten bottom nav gap',
    indexHtmlContent.includes('background-color: #08080a') &&
      indexHtmlContent.includes('min-height: 100lvh') &&
      css.includes('min-height: 100lvh') &&
      css.includes('bottom: max(0.4375rem, calc(env(safe-area-inset-bottom) - 1.0625rem))') &&
      css.includes('.odak-header-surface') &&
      css.includes('[class*="backdrop-blur"]') &&
      rootCssBlock.includes('overflow-x: clip') &&
      !htmlBodyCssBlock.includes('overflow-x: hidden') &&
      app.includes('syncThemeSurfaces') &&
      app.includes('visibilitychange') &&
      app.includes('pagehide') &&
      app.includes('pageshow') &&
      app.includes('requestAnimationFrame') &&
      !app.includes("opacity = '0.999'") &&
      dashboard.includes('active={!standaloneOrIOS}') &&
      viteConfigContent.includes('manifest: false') &&
      !mainTsx.includes("controllerchange', () => {\n            if (refreshing) return;\n            refreshing = true;\n            window.location.reload()")
  );

  return { passed, failed, logs };
}
