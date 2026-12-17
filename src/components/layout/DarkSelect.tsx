import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface DarkSelectOption {
  value: string;
  label: string;
  dateText?: string;
  timeText?: string;
  groupBadge?: string;
  metaText?: string;
  conflictBadge?: string;
  conflictVariant?: 'error' | 'warning';
  disabled?: boolean;
}

interface DarkSelectProps {
  value: string;
  options: DarkSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
}

interface MenuPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const VIEWPORT_MARGIN = 8;
const MENU_MAX_HEIGHT = 320;
const MENU_MIN_HEIGHT = 96;

/**
 * Accessible dark-themed select. Native <select> option lists cannot be
 * themed reliably on desktop browsers (they open as a light OS menu), so the
 * trigger is a combobox button and the options render in a body portal with
 * fixed positioning: never clipped by the modal/table overflow, always above
 * table rows and sticky footers.
 */
export const DarkSelect: React.FC<DarkSelectProps> = ({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  className = '',
  placeholder = '',
}) => {
  const baseId = useId().replace(/:/g, '');
  const listId = `dark-select-${baseId}`;
  const optionId = (index: number) => `${listId}-option-${index}`;

  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<MenuPosition | null>(null);

  const enabledIndices = options
    .map((option, index) => (option.disabled ? -1 : index))
    .filter((index) => index >= 0);

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const selectedLabel = selectedOption?.label || placeholder;

  const focusOption = (index: number) => {
    if (index < 0 || index >= options.length || options[index].disabled) return;
    setActiveIndex(index);
  };

  const openMenu = (direction: 'first' | 'last' | 'selected' = 'selected') => {
    if (disabled || options.length === 0) return;
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;

    const width = Math.min(
      Math.max(rect.width, 240),
      Math.max(240, window.innerWidth - VIEWPORT_MARGIN * 2)
    );
    const left = Math.min(
      Math.max(rect.left, VIEWPORT_MARGIN),
      Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN)
    );
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const openUp = spaceBelow < MENU_MIN_HEIGHT && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(
      MENU_MIN_HEIGHT,
      Math.min(MENU_MAX_HEIGHT, available - 4)
    );

    setPosition(
      openUp
        ? { left, width, bottom: window.innerHeight - rect.top + 4, maxHeight }
        : { left, width, top: rect.bottom + 4, maxHeight }
    );

    const fallback = direction === 'last' ? enabledIndices[enabledIndices.length - 1] : enabledIndices[0];
    const initial =
      direction === 'selected' && selectedIndex >= 0 && !options[selectedIndex]?.disabled
        ? selectedIndex
        : fallback;
    setActiveIndex(initial ?? -1);
    setOpen(true);
  };

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) buttonRef.current?.focus();
  };

  const selectValue = (nextValue: string) => {
    onChange(nextValue);
    closeMenu(true);
  };

  const moveActive = (step: 1 | -1) => {
    if (enabledIndices.length === 0) return;
    const current = enabledIndices.indexOf(activeIndex);
    const next =
      current < 0
        ? step === 1
          ? 0
          : enabledIndices.length - 1
        : (current + step + enabledIndices.length) % enabledIndices.length;
    setActiveIndex(enabledIndices[next]);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        openMenu(event.key === 'ArrowUp' ? 'last' : 'first');
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        // Keep Escape local to the menu: the modal shell must stay open.
        event.stopPropagation();
        closeMenu(true);
        break;
      case 'Tab':
        closeMenu();
        break;
      case 'ArrowDown':
        event.preventDefault();
        moveActive(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        moveActive(-1);
        break;
      case 'Home':
        event.preventDefault();
        focusOption(enabledIndices[0]);
        break;
      case 'End':
        event.preventDefault();
        focusOption(enabledIndices[enabledIndices.length - 1]);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (activeIndex >= 0 && options[activeIndex] && !options[activeIndex].disabled) {
          selectValue(options[activeIndex].value);
        }
        break;
      default:
        break;
    }
  };

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onResize = () => closeMenu();

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  const menu =
    open && position
      ? createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            className="odak-select-menu odak-scroll-inner fixed z-[200] overflow-y-auto overscroll-contain rounded-xl border p-1 shadow-2xl"
            style={{
              left: position.left,
              width: position.width,
              top: position.top,
              bottom: position.bottom,
              maxHeight: position.maxHeight,
            }}
          >
            {options.map((option, index) => {
              const isSelected = option.value === value;
              const isActive = index === activeIndex;
              return (
                <div
                  key={option.value}
                  id={optionId(index)}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  title={option.label}
                  data-active={isActive ? 'true' : undefined}
                  data-selected={isSelected ? 'true' : undefined}
                  onMouseEnter={() => focusOption(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (!option.disabled) selectValue(option.value);
                  }}
                  className={`odak-select-option flex cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs ${
                    option.disabled
                      ? option.conflictBadge
                        ? 'cursor-not-allowed opacity-85 bg-red-500/10'
                        : 'cursor-not-allowed opacity-40'
                      : ''
                  }`}
                >
                  <span className="min-w-0 flex flex-wrap items-center gap-1.5">
                    {option.dateText ? (
                      <>
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold font-mono text-[11px] shrink-0">
                          {option.dateText}
                        </span>
                        {option.timeText && (
                          <span className="font-semibold text-neutral-100 tabular-nums shrink-0">
                            {option.timeText}
                          </span>
                        )}
                        {option.groupBadge && (
                          <span className="px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] shrink-0">
                            {option.groupBadge}
                          </span>
                        )}
                        {option.metaText && (
                          <span className="text-neutral-300 truncate">{option.metaText}</span>
                        )}
                      </>
                    ) : (
                      <span className="truncate">{option.label}</span>
                    )}
                    {option.conflictBadge && (
                      <span
                        className={`px-1.5 py-0.5 rounded font-bold text-[10px] shrink-0 ${
                          option.conflictVariant === 'warning'
                            ? 'bg-amber-500/20 border border-amber-500/35 text-amber-200'
                            : 'bg-red-500/20 border border-red-500/40 text-red-200'
                        }`}
                      >
                        ⚠ {option.conflictBadge}
                      </span>
                    )}
                  </span>
                  {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />}
                </div>
              );
            })}
          </div>,
          document.body
        )
      : null;

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        ref={buttonRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        disabled={disabled}
        title={selectedLabel || undefined}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={handleKeyDown}
        className="odak-select flex min-h-[44px] w-full items-center justify-between gap-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 disabled:cursor-not-allowed disabled:opacity-50"
        style={{ backgroundImage: 'none', paddingRight: '0.75rem' }}
      >
        <span className={`min-w-0 flex items-center gap-1.5 truncate ${selectedOption ? '' : 'text-neutral-500'}`}>
          {selectedOption?.dateText ? (
            <>
              <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold font-mono text-[11px] shrink-0">
                {selectedOption.dateText}
              </span>
              {selectedOption.timeText && (
                <span className="font-semibold text-neutral-100 tabular-nums shrink-0">
                  {selectedOption.timeText}
                </span>
              )}
              {selectedOption.groupBadge && (
                <span className="px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] shrink-0">
                  {selectedOption.groupBadge}
                </span>
              )}
              {selectedOption.metaText && (
                <span className="text-neutral-300 truncate">{selectedOption.metaText}</span>
              )}
              {selectedOption.conflictBadge && (
                <span
                  className={`px-1.5 py-0.5 rounded font-bold text-[10px] shrink-0 ${
                    selectedOption.conflictVariant === 'warning'
                      ? 'bg-amber-500/20 border border-amber-500/35 text-amber-200'
                      : 'bg-red-500/20 border border-red-500/40 text-red-200'
                  }`}
                >
                  ⚠ {selectedOption.conflictBadge}
                </span>
              )}
            </>
          ) : (
            <span className="truncate">{selectedLabel || '\u00a0'}</span>
          )}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-neutral-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {menu}
    </div>
  );
};
