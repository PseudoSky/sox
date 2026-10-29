/**
 * Tier: unit (jsdom, fake `matchMedia`). Failure mode guarded: `usePrefersReducedMotion` handed its effect a NEW function on
 * every render (`window.matchMedia.bind(window)`), so every render tore the media-query listener down and re-subscribed.
 * Fidelity gap: the media query is a hand-rolled `MediaQueryList`; a real browser's change delivery is not exercised
 * (the OS toggle itself is checked by hand, see UI-SPEC section 11).
 *
 * Seeded fault (red evidence): restore `window.matchMedia.bind(window)` as the default in reduced-motion.ts; the
 * re-subscription spec then sees one addEventListener per render instead of one.
 */
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePrefersReducedMotion } from './reduced-motion';

interface FakeList {
  matches: boolean;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
}

function installMatchMedia(matches: boolean): { list: FakeList; listeners: Array<(e: { matches: boolean }) => void> } {
  const listeners: Array<(e: { matches: boolean }) => void> = [];
  const list: FakeList = {
    matches,
    addEventListener: vi.fn((_type: string, l: (e: { matches: boolean }) => void) => listeners.push(l)),
    removeEventListener: vi.fn(),
  };
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => list) });
  return { list, listeners };
}

const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
afterEach(() => {
  if (original !== undefined) Object.defineProperty(window, 'matchMedia', original);
  else Reflect.deleteProperty(window, 'matchMedia');
});

function Probe({ onValue }: { onValue(v: boolean): void }): null {
  onValue(usePrefersReducedMotion());
  return null;
}

describe('usePrefersReducedMotion subscription', () => {
  it('7aa7ca41 AC-UI11 re-rendering the host subscribes to the media query once, not once per render', () => {
    const { list } = installMatchMedia(false);
    const seen: boolean[] = [];
    const ui = render(<Probe onValue={(v) => seen.push(v)} />);
    for (let i = 0; i < 5; i++) ui.rerender(<Probe onValue={(v) => seen.push(v)} />);
    expect(list.addEventListener).toHaveBeenCalledTimes(1);
    expect(list.removeEventListener).not.toHaveBeenCalled();
    ui.unmount();
    expect(list.removeEventListener).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-UI11 a change event flips the value and the listener survives the re-render it causes', () => {
    const { list, listeners } = installMatchMedia(false);
    const seen: boolean[] = [];
    render(<Probe onValue={(v) => seen.push(v)} />);
    expect(seen.at(-1)).toBe(false);
    act(() => listeners.forEach((l) => l({ matches: true })));
    expect(seen.at(-1)).toBe(true);
    expect(list.addEventListener).toHaveBeenCalledTimes(1);
  });

  it('7aa7ca41 AC-UI11 a browser without matchMedia reads as no preference', () => {
    Reflect.deleteProperty(window, 'matchMedia');
    const seen: boolean[] = [];
    render(<Probe onValue={(v) => seen.push(v)} />);
    expect(seen.at(-1)).toBe(false);
  });
});
