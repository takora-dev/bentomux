/* ---------------- yes/no segmented toggle ----------------
   Two-option boolean control styled like the remote on/off switch
   (off side first, active side carries the .seg accent). Labels default
   to No/Yes; pass `labels` for other wordings (e.g. Active/Inactive on
   the agent resource tabs). tag 'span' variant exists for contexts
   that already live inside a <button> (resource cards/rows), since
   nested <button> elements are invalid HTML.

   The moving half is a separate element (the "thumb") that slides
   between the two sides. Moving a highlight between two fixed sides
   in one frame reads as a jump; a thumb that slides reads as the
   control being thrown — the same trick a physical switch uses.

   The thumb logic lives in seg.ts, shared with the multi-option
   segmented control (Theme, view mode). Building a `.seg` by hand is
   easy to get wrong — the fill lives on the thumb, so a hand-built
   `.seg` without one shows no active state at all. */

import { segControl } from './seg';

export function toggleSeg(
  on: boolean,
  onChange: (next: boolean) => void,
  opts?: { labels?: [string, string]; tag?: 'span' | 'button' },
): HTMLElement {
  const [offLabel, onLabel] = opts?.labels ?? ['No', 'Yes'];
  const tag = opts?.tag ?? 'button';
  let current = on;

  /* The control owns the slide: it moves the thumb first and then calls
     the option's handler. onChange runs AFTER the slide has started, so
     a caller that rebuilds the control (Settings repaints the whole
     section) cannot replace the thumb before it had a chance to move. */
  const control = segControl([
    {
      label: offLabel,
      onClick: () => {
        if (!current) return;
        current = false;
        onChange(false);
      },
    },
    {
      label: onLabel,
      onClick: () => {
        if (current) return;
        current = true;
        onChange(true);
      },
    },
  ], on ? 1 : 0, { tag });

  return control.el;
}
