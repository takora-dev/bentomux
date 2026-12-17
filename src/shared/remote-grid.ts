/* Grid arbitration for a pane shared with a remote viewer. One pty runs one
grid, but the desktop and the phone want different sizes: the phone asserts
its own viewport, and the desktop pane letterboxes at the pty's grid until
the viewer leaves. These helpers pin the desktop side of that decision; they
are pure so tests can exercise them without a terminal. */

export interface Grid {
  rows: number;
  cols: number;
}

export function sameGrid(a: Grid, b: Grid): boolean {
  return a.rows === b.rows && a.cols === b.cols;
}

/* what the desktop does with a daemon grid echo. `held` says whether a
   remote viewer currently owns the pane's grid — the same signal that
   gates the desktop's resize requests server-side, so the renderer and
   the backend cannot disagree. A mismatch with no viewer is an orphaned
   hold (a hard kill or crash left the daemon at the viewer's grid with
   nobody left to restore it): the desktop re-asserts its own size via the
   next refit instead of adopting. */
export type GridEchoAction = 'match' | 'adopt' | 'reassert';

export function gridEchoAction(term: Grid, daemon: Grid, held: boolean): GridEchoAction {
  if (daemon.rows < 2 || daemon.cols < 2) return 'match';
  if (sameGrid(term, daemon)) return 'match';
  return held ? 'adopt' : 'reassert';
}

/* true when a refit proposal would move the display off the grid the pty
   actually runs — the remote-viewer hold. The pane then keeps drawing at the
   daemon grid so the display and the shell keep agreeing. */
export function heldOffProposal(proposal: Grid, daemon: Grid): boolean {
  if (daemon.rows < 2 || daemon.cols < 2) return false;
  return !sameGrid(proposal, daemon);
}
