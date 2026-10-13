# ORM Design System — Master Specification

**Scope:** ODAK Rattrapage Manager (Vite + React + Tailwind v4). Single source of truth for all UI work.
**Brand:** ODAK red (primary), black/charcoal (workspace), gold (restrained secondary). No purple/pink. No rainbow accents.
**Influences:** UI/UX Pro Max (system rules) · QuickLiquid (selective glass only) · Apple Design (fluid motion).

## 1. Brand tokens (`@theme` in `src/index.css`)

| Token | Value | Use |
|---|---|---|
| `--color-odak-red` | `#DC2626` | Primary actions, active states, selected controls, key data accents |
| `--color-odak-red-bright` | `#EF4444` | Chart strokes, hover states on dark |
| `--color-odak-gold` | `#F59E0B` | Restrained secondary accent only (session pills, highlights) |
| `--color-odak-ink` | `#0c0c0e` | App shell / sidebar background |
| `--color-odak-panel` | `#17171a` | Cards and panels on dark surfaces |
| `--color-odak-line` | `rgba(255,255,255,0.08)` | Subtle borders on dark (no heavy shadows) |
| `--odak-radius` | `0.75rem` (rounded-xl) | Cards, buttons, inputs — never pill/circle for nav actives |
| `--odak-ease` | `cubic-bezier(0.32, 0.72, 0, 1)` | All transitions |
| `--odak-fast` / `--odak-med` | `150ms` / `300ms` | Hover vs layout transitions |

Semantic status colors (dots/badges ONLY where they convey real status):
red = danger/rejected · amber = pending/review · emerald = confirmed/ok · blue = info · neutral = inactive. Never one accent per card.

## 2. Typography

Plus Jakarta Sans (UI), JetBrains Mono (IDs, dates, counts — always `tabular-nums`).
Scale: page `h1` text-xl bold tight · section `h2/h3` text-sm bold · body text-xs · meta text-[11px]/text-[10px].
Headings dark: `text-white`; body: `text-neutral-400`; light surfaces: `text-neutral-900` / `text-neutral-500`.
Contrast rule: body text on light ≥ neutral-600; on dark ≥ neutral-300. Muted meta (`neutral-500` on white) is measurement-only.

## 3. Surfaces & hierarchy

`ink` workspace → `panel` cards (`border-white/10`, radius-xl, no heavy shadow) → inset rows (`white/[0.03]`).
Light pages: white cards, `border-neutral-200`, `shadow-2xs` max. One level of nesting max; no cards-in-cards.
Spacing: page `space-y-5/6`, card `p-4/5`, section gaps `gap-3/4`, max width `max-w-7xl`.

## 4. Components (shared classes in `index.css`, `@layer components`)

- `.odak-btn-primary` (red-600→500, white bold xs, rounded-xl, px-4 py-2) · `.odak-btn-dark` (neutral-900) · `.odak-btn-ghost` · `.odak-btn-danger-outline`
- `.odak-input`, `.odak-select` (dark + light variants via wrapping context — see classes)
- `.odak-chip` (mono count chips), `.odak-badge-*` (status badges keep existing shapes)
- `.odak-table` (sticky thead, divide-y, tabular-nums)
- `.odak-modal` (fixed overlay, max-w-lg/2xl, max-h-90vh scroll, rounded-2xl) + `.odak-modal-actions` (sticky bottom bar)
- `.odak-empty` (centered icon + title + hint + optional action)
- Sidebar: `.odak-sidebar-active` (red tint + border, radius inherited `rounded-xl` — NEVER pill/circle) · `.odak-sidebar-hover`
- Touch targets ≥ 36px controls, ≥ 44px nav/mobile. Focus: `focus-visible:ring-2 ring-red-500`.

## 5. States

Loading: spinner + label, layout-stable. Empty: `.odak-empty` with honest copy + action. Error: red panel + message + retry button (never fake zeros). Disabled: `disabled:opacity-50`, distinct from readable text.

## 6. Motion (Apple-derived, via `motion/react`)

- Page/section entrances: spring, `stiffness: 210, damping: 26` (≈ critically damped, no bounce), stagger 60ms max; opacity+transform only.
- Sidebar collapse 300ms `var(--odak-ease)` width + label fade (already implemented, keep).
- Press feedback immediate (scale/active bg on pointer-down styles).
- Interruptible: springs re-target from current values; never lock input mid-transition.
- `prefers-reduced-motion`: opacity-only cross-fades, no movement (existing guards kept).
- No scroll-jacking, parallax, page-load choreography, or layout-dimension animation.

## 7. Glass (QuickLiquid-inspired, dependency-free)

No `quick-liquid` npm dependency (no bun toolchain in this environment; avoids lockfile churn and unverifiable native behavior). Selective CSS glass only:
- `.odak-glass-nav` (mobile bottom nav): `backdrop-filter: blur(20px) saturate(180%)` + dark tint, `@supports` fallback to solid.
- Dialog scrims stay opaque (readability first). No refraction over tables/charts/forms.
- `prefers-reduced-transparency`: solid surfaces, blur off.

## 8. Responsive

Breakpoints: `sm` 640 · `md` 768 · `lg` 1024 · `xl` 1280 (Tailwind defaults).
Desktop: full grids (stats ×6, ops 7/5, chart bottom-right col-span-2). Tablet: 2–3 col. Mobile: stacked, bottom-nav clearance `pb-[calc(3.5rem+env(safe-area-inset-bottom)+1rem)]`, drawer-free More page, day-strip calendar. iOS standalone header inset once. No horizontal overflow (tables scroll-x internally).

## 9. PWA/viewport

`viewport-fit=cover`, `100dvh` shell with `100vh` fallback, theme-color `#111111`, standalone display, bottom-nav safe-area padding. No manifest changes without a viewport bug.

## 10. Non-goals (explicit)

No purple/pink accents · no per-card rainbow · no giant single-container pages · no glow/neon · no full-bleach opacity sections · no emoji icons · no mock data · no auto-messaging · no second backends/databases.
