import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { h } from './dom';
import {
  applyMotionPref,
  motionEnabled,
  motionSuppressed,
  replay,
  exitThenRemove,
  playExit,
  swapContent,
  enterSwap,
} from './motion';

const motionCss = readFileSync('src/styles/05-motion.css', 'utf8');

/* an animationend event carrying the keyframe name — the helper only
   removes the element when the animation it started is the one that ended */
const animationEnd = (name: string): Event => {
  const event = new Event('animationend', { bubbles: false });
  Object.defineProperty(event, 'animationName', { value: name });
  return event;
};

/* The motion layer is the app's answer to "everything feels broken".
   Its job is to make the interface move in one consistent way — and,
   just as important, to stop moving when the user says so. These tests
   cover the two halves of that promise: the switch works, and the
   switch reaches the stylesheet rather than living in one component. */

afterEach(() => {
  document.documentElement.className = '';
  document.body.replaceChildren();
});

describe('motion preference', () => {
  it('treats an absent preference as motion on', () => {
    expect(motionEnabled(undefined)).toBe(true);
    expect(motionEnabled(true)).toBe(true);
  });

  it('treats an explicit false as motion off', () => {
    expect(motionEnabled(false)).toBe(false);
  });

  it('writes the motion-off class on <html>', () => {
    applyMotionPref(false);
    expect(document.documentElement.classList.contains('motion-off')).toBe(true);
    applyMotionPref(true);
    expect(document.documentElement.classList.contains('motion-off')).toBe(false);
    applyMotionPref(undefined);
    expect(document.documentElement.classList.contains('motion-off')).toBe(false);
  });
});

describe('motion stylesheet', () => {
  it('reads every duration from a token, so one switch reaches the whole app', () => {
    /* A hard-coded duration would ignore the Motion switch — the switch
       only works if every rule reads its timing from a token. So no
       animation shorthand in this layer may carry a literal time value. */
    const shorthands = [...motionCss.matchAll(/animation:[^;}]+/g)].map(m => m[0]);
    expect(shorthands.length).toBeGreaterThan(0);
    for (const shorthand of shorthands) {
      expect(shorthand, shorthand).not.toMatch(/[\s(]\d*\.?\d+s\b/);
    }
    /* the durations the layer declares are all reachable as tokens */
    for (const token of ['--motion-instant', '--motion-fast', '--motion-base', '--motion-slow']) {
      expect(motionCss).toContain(token + ':');
    }
  });

  it('zeroes every duration token when motion is off', () => {
    expect(motionCss).toMatch(/:root\.motion-off\{[^}]*--motion-fast:0s/);
    expect(motionCss).toMatch(/:root\.motion-off\s+\*[^}]*animation-duration:0s!important/);
  });

  it('honours the OS reduced-motion preference over everything else', () => {
    expect(motionCss).toMatch(/@media \(prefers-reduced-motion:reduce\)\{[\s\S]*animation-duration:\.01ms!important/);
  });

  it('drops the compositor promotion once the animation is over', () => {
    /* the rule has to beat the `:root .foo` rules that set will-change,
       so it carries :root and the class together */
    expect(motionCss).toMatch(/:root \.motion-settled\{[^}]*will-change:auto!important/);
    expect(motionCss).toMatch(/:root \.motion-settled \*\{[^}]*will-change:auto!important/);
  });

  it('puts the exit rules after the entrance rules', () => {
    /* a leaving surface keeps its entrance rule in the cascade. Both have
       the same specificity, so the later rule must be the exit one —
       otherwise a modal would animate in while it animates out. */
    const enterAt = motionCss.indexOf(':root .motion-enter{');
    const exitAt = motionCss.indexOf(':root .motion-exit{');
    expect(enterAt).toBeGreaterThan(-1);
    expect(exitAt).toBeGreaterThan(enterAt);
  });
});

describe('motion helpers', () => {
  it('replays an animation that is already on the element', () => {
    const el = h('div', { class: 'page-enter' });
    document.body.append(el);
    /* adding a class that is already there changes nothing, so the helper
       removes it, forces a recalc, and adds it back */
    replay(el, 'page-enter');
    expect(el.classList.contains('page-enter')).toBe(true);
  });

  it('removes an element when its exit animation ends', async () => {
    const el = h('div', { class: 'panel' });
    document.body.append(el);
    exitThenRemove(el, 'motion-exit', 'motion-fade-out', 1000);
    expect(el.classList.contains('motion-exit')).toBe(true);
    el.dispatchEvent(animationEnd('motion-fade-out'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(el.isConnected).toBe(false);
  });

  it('keeps an element when an unrelated animation ends', async () => {
    const el = h('div', { class: 'panel' });
    document.body.append(el);
    exitThenRemove(el, 'motion-exit', 'motion-fade-out', 1000);
    el.dispatchEvent(animationEnd('something-else'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(el.isConnected).toBe(true);
  });

  it('removes an element even when the animation never fires', async () => {
    vi.useFakeTimers();
    try {
      const el = h('div');
      document.body.append(el);
      exitThenRemove(el, 'motion-exit', 'motion-fade-out', 100);
      vi.advanceTimersByTime(150);
      expect(el.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves playExit immediately when motion is suppressed', async () => {
    applyMotionPref(false);
    const el = h('div');
    document.body.append(el);
    let resolved = false;
    void playExit(el, 'motion-exit', 'motion-fade-out', 5000).then(() => { resolved = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resolved).toBe(true);
    /* the caller must not be left with a class that never animates */
    expect(el.classList.contains('motion-exit')).toBe(false);
  });

  it('releases the compositor promotion when the animation ends', () => {
    /* `will-change` keeps an element on its own compositor layer. That is
       what makes the first frames of an animation cheap, but a layer that
       is never demoted is composited on every frame of the app from then
       on — including the frames the WebGL terminal repaints. Measured in
       WKWebView: the terminal page and the Settings section kept their
       layer for as long as they lived. */
    const el = h('div', { class: 'page-enter' });
    document.body.append(el);
    replay(el, 'page-enter');
    expect(el.classList.contains('motion-settled')).toBe(false);
    el.dispatchEvent(new Event('animationend', { bubbles: true }));
    expect(el.classList.contains('motion-settled')).toBe(true);
  });

  it('takes the promotion back when a new animation starts', () => {
    const el = h('div', { class: 'page-enter' });
    document.body.append(el);
    replay(el, 'page-enter');
    el.dispatchEvent(new Event('animationend', { bubbles: true }));
    expect(el.classList.contains('motion-settled')).toBe(true);
    /* a surface that animates again must be promoted again, or its first
       frames are the slow ones the promotion was there to avoid */
    el.dispatchEvent(new Event('animationstart', { bubbles: true }));
    expect(el.classList.contains('motion-settled')).toBe(false);
  });

  it('reports motion as suppressed when the switch is off', () => {
    applyMotionPref(false);
    expect(motionSuppressed()).toBe(true);
    applyMotionPref(true);
    expect(motionSuppressed()).toBe(false);
  });
});

describe('swapContent()', () => {
  it('replaces the host content and marks the new content as arriving', () => {
    const host = h('div');
    host.append(h('span', {}, 'old'));
    const next = h('div', { class: 'settings-section' }, 'new');
    swapContent(host, next);
    expect(host.textContent).toBe('new');
    expect(host.children.length).toBe(1);
    expect(next.classList.contains('motion-swap-in')).toBe(true);
  });

  it('skips null children', () => {
    const host = h('div');
    swapContent(host, null, h('span', {}, 'kept'), undefined);
    expect(host.textContent).toBe('kept');
    expect(host.children.length).toBe(1);
  });

  it('re-animates when the same host is swapped twice in a row', () => {
    const host = h('div');
    swapContent(host, h('div', {}, 'first'));
    const second = h('div', {}, 'second');
    swapContent(host, second);
    /* the class is removed and re-added, so the second swap animates too —
       a list that redraws and then fills in would otherwise be silent */
    expect(second.classList.contains('motion-swap-in')).toBe(true);
  });

  it('marks a single element as arriving', () => {
    const el = h('div');
    enterSwap(el);
    expect(el.classList.contains('motion-swap-in')).toBe(true);
  });
});
