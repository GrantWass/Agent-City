import { expect, it } from 'vitest';
import { goals, moveEdge, nextShot, original, replaysInUse, setReplays, snapTo, toggleReplay, type TweakClip } from '../../frontend/src/components/soccaTweak.js';

const list = (): TweakClip[] => [
  { id: 'c1', in: 10, out: 26, label: "42'", net: 17, live_out: 20, replays: [[20.4, 26], [30, 36]], auto: [10, 20], check: 'odd' },
  { id: 'c2', in: 50, out: 60, label: "79'", net: 57, live_out: 60, replays: [[70, 76]], auto: [50, 60] },
  { id: 'c3', in: 70, out: 76, label: "79'", replay: true },
];

it('groups a goal with the replay after it and knows which one is in use', () => {
  const clips = list();
  expect(goals(clips)).toEqual([[0, 1], [1, 3]]);
  expect(goals(clips).map(span => replaysInUse(clips, span))).toEqual([[0], [0]]);
  const nudged = moveEdge(clips, 2, 'start', 71, 100);
  expect(replaysInUse(nudged, [1, 3])).toEqual([0]);
});

it('swaps a joined replay for a separate one, for none, and back', () => {
  const clips = list();
  const other = setReplays(clips, [0, 1], [1]);
  expect(other.map(c => [c.id, c.in, c.out])).toEqual([['c1', 10, 20], ['c4', 30, 36], ['c2', 50, 60], ['c3', 70, 76]]);
  expect(replaysInUse(other, goals(other)[0])).toEqual([1]);
  const none = setReplays(other, goals(other)[0], []);
  expect(none.map(c => c.id)).toEqual(['c1', 'c2', 'c3']);
  expect(replaysInUse(none, goals(none)[0])).toEqual([]);
  expect(setReplays(none, goals(none)[0], [0])[0].out).toBe(26);
  expect(clips).toEqual(list());
});

it('plays several replays, and adding or removing one leaves the trims of the others', () => {
  const clips = list();
  const both = toggleReplay(clips, [0, 1], 1);
  expect(both.map(c => [c.id, c.in, c.out])).toEqual([['c1', 10, 26], ['c4', 30, 36], ['c2', 50, 60], ['c3', 70, 76]]);
  expect(replaysInUse(both, goals(both)[0])).toEqual([0, 1]);
  const trimmed = moveEdge(both, 1, 'start', 31, 100);
  const one = toggleReplay(trimmed, goals(trimmed)[0], 0);
  expect(one.map(c => [c.in, c.out])).toEqual([[10, 20], [31, 36], [50, 60], [70, 76]]);
  expect(toggleReplay(one, goals(one)[0], 1).map(c => c.id)).toEqual(['c1', 'c2', 'c3']);
  const automatic = [{ ...clips[0], plays: 2 }];
  expect(original(automatic, [0, 1])?.map(c => [c.in, c.out])).toEqual([[10, 26], [30, 36]]);
});

it('moves an end without losing where the live action stops', () => {
  const clips = list();
  expect(moveEdge(clips, 0, 'end', 25, 100)[0]).toMatchObject({ out: 25, live_out: 20, check: '' });
  expect(moveEdge(clips, 0, 'end', 19, 100)[0]).toMatchObject({ out: 19, live_out: 19 });
  expect(moveEdge(clips, 1, 'end', 61, 100)[1]).toMatchObject({ out: 61, live_out: 61 });
  expect(moveEdge(clips, 1, 'start', 90, 100)[1].in).toBe(59.5);
  expect(moveEdge(clips, 2, 'end', 500, 78)[2].out).toBe(78);
  expect(moveEdge(clips, 0, 'start', -3, 100)[0].in).toBe(0);
});

it('steps to camera changes, clear of a fade', () => {
  const shots: [number, number][] = [[8, 8.04], [12, 12.6], [20, 20.04]];
  expect(nextShot(shots, 'start', 10, 1)).toBe(12.85);
  expect(nextShot(shots, 'start', 10, -1)).toBe(8.29);
  expect(nextShot(shots, 'end', 19.84, -1)).toBe(11.84);
  expect(nextShot(shots, 'end', 19.84, 1)).toBeNull();
});

it('goes back to the automatic cut', () => {
  const clips = list();
  expect(original(clips, [0, 1])).toBeNull();
  const changed = setReplays(moveEdge(clips, 0, 'start', 12, 100), [0, 1], []);
  expect(original(changed, [0, 1])?.[0]).toMatchObject({ in: 10, out: 26, live_out: 20 });
  expect(original([{ id: 'c1', in: 1, out: 5, label: '' }], [0, 1])).toBeNull();
});

it('lands a dragged end on a camera change only when it is close', () => {
  const shots: [number, number][] = [[8, 8.04], [12, 12.6]];
  expect(snapTo(shots, 'start', 8.4)).toBe(8.29);
  expect(snapTo(shots, 'start', 8.1)).toBe(8.29);
  expect(snapTo(shots, 'end', 11.7)).toBe(11.84);
  expect(snapTo(shots, 'end', 10.123)).toBe(10.12);
});
