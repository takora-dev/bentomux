import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { segControl } from './seg';

const componentCss = readFileSync('src/styles/20-components.css', 'utf8');

/* Every segmented control in the app shows its active state with a
   sliding "thumb". The fill lives on the thumb, so a control built
   without one shows NOTHING — that is how the Theme switch lost its pill.
   These tests pin the two halves of that promise: the component always
   makes a thumb, and the stylesheet has a fallback for a hand-built
   control that has none. */

describe('segControl()', () => {
  it('builds a thumb and marks the active option', () => {
    const control = segControl([{ label: 'Light' }, { label: 'Dark' }, { label: 'System' }], 1);
    const options = control.el.querySelectorAll('.seg-opt');
    expect(options.length).toBe(3);
    expect(control.el.querySelector('.seg-thumb')).not.toBeNull();
    expect(options[1].classList.contains('on')).toBe(true);
    expect(options[0].classList.contains('on')).toBe(false);
    expect(options[2].classList.contains('on')).toBe(false);
  });

  it('puts the thumb first so it paints under the labels', () => {
    const control = segControl([{ label: 'A' }, { label: 'B' }], 0);
    expect(control.el.firstElementChild?.classList.contains('seg-thumb')).toBe(true);
  });

  it('marks the thumb as decorative', () => {
    const control = segControl([{ label: 'A' }], 0);
    expect(control.el.querySelector('.seg-thumb')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('moves the active state when an option is selected', () => {
    const control = segControl([{ label: 'A' }, { label: 'B' }], 0);
    control.select(1);
    const options = control.el.querySelectorAll('.seg-opt');
    expect(options[1].classList.contains('on')).toBe(true);
    expect(options[0].classList.contains('on')).toBe(false);
  });

  it('calls the option handler on click', () => {
    let clicked = 0;
    const control = segControl([{ label: 'A', onClick: () => { clicked++; } }, { label: 'B' }], 0);
    (control.el.querySelectorAll('.seg-opt')[0] as HTMLElement).click();
    expect(clicked).toBe(1);
  });

  it('renders as spans when asked — a nested button would be invalid HTML', () => {
    const control = segControl([{ label: 'A' }, { label: 'B' }], 0, { tag: 'span' });
    const options = control.el.querySelectorAll('.seg-opt');
    expect([...options].every(o => o.tagName === 'SPAN')).toBe(true);
    expect([...options].every(o => o.getAttribute('role') === 'button')).toBe(true);
  });
});

describe('the segmented control stylesheet', () => {
  it('falls back to a label fill when there is no thumb', () => {
    /* a hand-built .seg has no thumb, so the active label must carry the
       fill itself — without this the active state is invisible */
    expect(componentCss).toMatch(/\.seg:not\(:has\(\.seg-thumb\)\)[^}]*\.on\{background:var\(--accent-tint\)\}/);
  });

  it('gives the floating surfaces the same fallback', () => {
    expect(componentCss).toMatch(/\.seg:not\(:has\(\.seg-thumb\)\)[^}]*\.on\{background:var\(--tint\)\}/);
  });

  it('transitions the thumb on the transform only', () => {
    /* the position is written directly and the slide is a transform; a
       transition on `left` would animate both at once and the two would
       fight, landing the thumb in the wrong place */
    const rule = componentCss.match(/\.seg \.seg-thumb\{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('transition:transform');
    expect(rule).not.toMatch(/transition:[^;}]*left/);
  });

});
