import { test } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { gridEchoAction, heldOffProposal, sameGrid } from './remote-grid.ts';

const G = (rows: number, cols: number) => ({ rows, cols });

test('a matching grid needs no action', () => {
  strictEqual(gridEchoAction(G(30, 120), G(30, 120), true), 'match');
  strictEqual(gridEchoAction(G(30, 120), G(30, 120), false), 'match');
  strictEqual(heldOffProposal(G(30, 120), G(30, 120)), false);
});

test('a mismatch from a held grid is adopted at the pty size, never re-requested', () => {
  /* a phone asserted its own viewport on a shared pty: the pane letterboxes */
  strictEqual(gridEchoAction(G(30, 120), G(20, 60), true), 'adopt');
  strictEqual(heldOffProposal(G(30, 120), G(20, 60)), true);
  /* a window refit while the hold is on stays off the proposal too */
  strictEqual(heldOffProposal(G(40, 100), G(20, 60)), true);
});

test('a mismatch with no holder is an orphaned hold: re-assert, never adopt', () => {
  /* the daemon still runs the viewer's grid after stop_remote's restore
     never ran (a hard kill): the desktop takes its size back instead of
     parking at the phone grid forever */
  strictEqual(gridEchoAction(G(30, 120), G(20, 60), false), 'reassert');
  strictEqual(gridEchoAction(G(20, 60), G(30, 120), false), 'reassert');
});

test('an unusable daemon grid is ignored', () => {
  strictEqual(gridEchoAction(G(30, 120), G(1, 80), true), 'match');
  strictEqual(gridEchoAction(G(30, 120), G(0, 0), false), 'match');
  strictEqual(heldOffProposal(G(30, 120), G(0, 0)), false);
});

test('sameGrid compares both axes', () => {
  strictEqual(sameGrid(G(2, 3), G(2, 3)), true);
  strictEqual(sameGrid(G(2, 3), G(3, 2)), false);
});
