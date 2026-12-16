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

  it('survives the theme cross-fade', () => {
    /* the theme fade REPLACES every transition on every element for the
       length of the fade, so a control that animates by transform had its
       transition replaced and jumped instead of sliding. The fade's list
       has to name transform. */
    const baseCss = readFileSync('src/styles/00-base.css', 'utf8');
    const fade = baseCss.match(/:root\.theme-fade \*[^{]*\{[^}]*\}/)?.[0] ?? '';
    expect(fade).toMatch(/transition:[^;}]*transform/);
  });

  it('promotes the animated surface up front', () => {
    /* without will-change the browser discovers the animation only once
       it starts and promotes the layer mid-flight, which costs the first
       frames — measured at 52ms p95 instead of 20ms on the sidebar rows */
    const motionCss = readFileSync('src/styles/05-motion.css', 'utf8');
    const rules = motionCss.match(/:root \.[a-z-]+\{[^}]*animation:[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(5);
    /* The EXIT rules are exempt: their element is removed the moment the
       animation ends, so a promoted layer would only be wasted memory.
       The dialog is exempt too: it carries a backdrop-filter, and
       promoting a filtered element costs more than the animation saves. */
    for (const rule of rules) {
      if (rule.includes('forwards')) continue;
      if (rule.includes('.dialog')) continue;
      /* a rule that disables the animation has nothing to promote */
      if (rule.includes('animation:none')) continue;
      expect(rule, rule).toContain('will-change:');
    }
  });

  it('does not transform the dialog, which carries a backdrop-filter', () => {
    /* transforming a filtered element makes the browser re-run the filter
       on every frame (measured: p95 25.9ms with a transform, 21.5ms
       with a fade) */
    const motionCss = readFileSync('src/styles/05-motion.css', 'utf8');
    const dialog = motionCss.match(/:root \.dialog\{[^}]*\}/)?.[0] ?? '';
    expect(dialog).toContain('motion-fade-in');
    expect(dialog).not.toContain('motion-pop-in');
  });
});
