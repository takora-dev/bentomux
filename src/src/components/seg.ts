/* ---------------- segmented control (multi-option) ----------------
   The same sliding-thumb control as toggleSeg, but for a control with
   more than two options: the Theme switch (Light/Dark/System), the
   resource view mode (List/Cards), the remote switch (Off/On).

   It exists as one component because building a `.seg` by hand is easy
   to get wrong: the fill lives on the sliding thumb, so a hand-built
   `.seg` without a thumb shows no active state at all. Every segmented
   control in the app goes through here.

   The thumb is measured against the active option, so options of
   different widths ("Light" vs "System") still land exactly. */

import { h } from '../dom';

export interface SegOption {
  label: string;
  /**
   * Called after the thumb has started sliding.
   *
   * The order matters: a caller that rebuilds the control in this
   * callback (Settings repaints the whole section on every change)
   * would otherwise replace the thumb before it had a chance to move,
   * and the slide would never be seen.
   */
  onClick?: () => void;
  /** an icon element drawn before the label */
  icon?: HTMLElement;
}

export interface SegControl {
  /** the host element, ready to be inserted */
  el: HTMLElement;
  /** move the thumb to the option at this index */
  select(index: number): void;
}

/**
 * Build a segmented control.
 *
 * `active` is the index of the option that starts selected.
 */
export function segControl(
  options: SegOption[],
  active: number,
  opts?: { tag?: 'button' | 'span' },
): SegControl {
  const tag = opts?.tag ?? 'button';
  const thumb = h('span', { class: 'seg-thumb', 'aria-hidden': 'true' });
  const host = h('div', { class: 'seg' }, thumb);
  const buttons: HTMLElement[] = [];
  let current = active;

  for (const [index, option] of options.entries()) {
    const button = h(tag, {
      class: 'seg-opt' + (index === active ? ' on' : ''),
      ...(tag === 'button' ? { type: 'button' } : { role: 'button', tabindex: '0' }),
    }, option.icon ?? null, option.label);
    button.addEventListener('click', () => {
      /* the thumb slides FIRST, then the caller is told — a caller that
         rebuilds the control would otherwise replace the thumb before it
         had a chance to move, and the slide would never be seen */
      select(index);
      option.onClick?.();
    });
    buttons.push(button);
    host.append(button);
  }

  /* The thumb's geometry, relative to the host's PADDING box.
   *
   * offsetLeft/offsetTop of a child are measured from the parent's PADDING
   * box, which is exactly the origin an absolutely positioned child is
   * placed against — so they need no correction.
   *
   * offsetWidth/offsetHeight are used rather than getBoundingClientRect:
   * they report the LAYOUT box in whole pixels, which is what the
   * absolutely positioned child is placed against. The rectangle's
   * fractional width would otherwise make the thumb a fraction narrower
   * than the label it covers. */
  const geometry = (): { left: number; top: number; width: number; height: number } | null => {
    const activeOption = buttons[current];
    if (!activeOption?.offsetWidth) return null;
    return {
      left: activeOption.offsetLeft,
      top: activeOption.offsetTop,
      width: activeOption.offsetWidth,
      height: activeOption.offsetHeight,
    };
  };

  /* Write the thumb's geometry onto the active option.
   *
   * The position is written WITHOUT a transition: the slide is done with
   * the transform (FLIP), and a transition on `left` at the same time
   * would animate the geometry and the transform together, so the two
   * would fight and the thumb would arrive in the wrong place. */
  const write = (box: { left: number; top: number; width: number; height: number }): void => {
    thumb.style.transition = 'none';
    thumb.style.left = box.left + 'px';
    thumb.style.top = box.top + 'px';
    thumb.style.width = box.width + 'px';
    thumb.style.height = box.height + 'px';
  };

  /* Move the thumb onto the active option.
   *
   * FLIP: the thumb is offset by the distance it still has to travel, and
   * the offset is released on the next frame so the browser slides it
   * there instead of teleporting.
   *
   * The release must happen with the transition ALREADY restored, and in a
   * different frame from the offset — written in one task the browser
   * coalesces them into a single style pass, sees no change, and the thumb
   * jumps. So the sequence is: offset (transition off) -> next frame:
   * restore the transition -> force a recalc -> clear the offset.
   *
   * The measurement is deferred to a frame: the control is often built
   * before it has its final width, and a thumb measured too early lands
   * in the wrong place. */
  const place = (animate: boolean): void => {
    const before = animate ? thumb.getBoundingClientRect() : null;
    const box = geometry();
    if (!box) return;
    write(box);
    if (!before || !before.width) {
      thumb.style.transform = '';
      return;
    }
    const track = host.getBoundingClientRect();
    /* the thumb's origin is the padding box, so its box-relative offset
       becomes a viewport position by adding the padding box's own origin */
    const dx = before.left - (box.left + track.left + host.clientLeft);
    const dy = before.top - (box.top + track.top + host.clientTop);
    if (!dx && !dy) return;    /* park the thumb at its old place, with the transition off */
    thumb.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    /* a forced recalc so the browser has the parked position in hand */
    void thumb.offsetWidth;
    /* The release waits for TWO frames: the first rAF callback runs BEFORE
       the frame it belongs to is painted, so releasing there would clear
       the offset before the browser ever drew the parked position — and
       the thumb would simply jump. The second frame is the first one
       where the parked position has actually been on screen. */
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        /* the transition is restored FIRST, then the offset is cleared: the
           browser sees the thumb jump to its real place and animates the
           difference */
        thumb.style.transition = '';
        void thumb.offsetWidth;
        thumb.style.transform = '';
      });
    });
  };

  const select = (index: number): void => {
    if (index < 0 || index >= buttons.length) return;
    if (index === current) {
      /* already there: re-place WITHOUT cancelling a slide that is still
         running. Writing the geometry again mid-slide would snap the
         thumb to its destination and kill the movement. */
      const box = geometry();
      if (box && !thumb.style.transform) write(box);
      return;
    }
    current = index;
    buttons.forEach((button, i) => button.classList.toggle('on', i === index));
    place(true);
  };

  requestAnimationFrame(() => place(false));
  /* The host can change width (the window resizes, a font loads, the modal
     grows). A ResizeObserver re-places the thumb then, and — unlike a
     window listener — it stops on its own when the control is removed. */
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => place(false));
    observer.observe(host);
  }
  return { el: host, select };
}
