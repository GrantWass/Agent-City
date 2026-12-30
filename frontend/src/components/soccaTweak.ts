// The arithmetic behind the clip tweaks, kept apart from the screen so it can be tested.
// A goal is one clip plus any replay clips straight after it. A replay that follows the live
// action directly is part of the same clip: `live_out` is where the live action ends.

export type TweakClip = {
  id: string; in: number; out: number; label: string; replay?: boolean; check?: string
  net?: number; live_out?: number; replays?: [number, number][]; auto?: [number, number]
  proof?: string   // what shows it is the right goal; "" when nothing does, absent on clips made by hand
  plays?: number   // how many of `replays`, from the first, the automatic cut plays
}
export type Edge = 'start' | 'end'
export type Shots = [number, number][]

const SHORTEST = 0.5
const AFTER = 0.25, BEFORE = 0.16   // kept clear of a camera change, as in socca/shots.py
const round = (t: number) => Math.round(t * 100) / 100

/** Where each goal's clips begin and end in the list: [first, past the last]. */
export function goals(clips: TweakClip[]): [number, number][] {
  const out: [number, number][] = []
  clips.forEach((clip, i) => {
    if (clip.replay && out.length) out[out.length - 1][1] = i + 1
    else out.push([i, i + 1])
  })
  return out
}

export const joined = (clip: TweakClip) => clip.live_out != null && clip.out > clip.live_out + 0.05

/** Which offered replays a goal plays, in order; -1 stands for one that isn't on offer. */
export function replaysInUse(clips: TweakClip[], [first, last]: [number, number]): number[] {
  const main = clips[first]
  const offered = main.replays ?? []
  const played = clips.slice(first + 1, last).map((clip): [number, number] => [clip.in, clip.out])
  if (joined(main)) played.unshift([main.live_out!, main.out])
  return played.map(([a, b]) => {
    // the replay may have been nudged since, so the one it overlaps most is the one in use
    const shared = offered.map(([x, y]) => Math.min(b, y) - Math.max(a, x))
    const best = shared.indexOf(Math.max(...shared))
    return best >= 0 && shared[best] > 0.5 ? best : -1
  })
}

function freshId(clips: TweakClip[]): string {
  return `c${Math.max(0, ...clips.map(clip => Number(/^c(\d+)$/.exec(clip.id)?.[1] ?? 0))) + 1}`
}

/** Play these offered replays after a goal, in this order. One straight after the goal goes first. */
export function setReplays(clips: TweakClip[], [first, last]: [number, number], choices: number[]): TweakClip[] {
  const main = clips[first]
  const live = main.live_out ?? main.out
  const next: TweakClip = { ...main, out: live, live_out: live, check: '' }
  const extra: TweakClip[] = []
  for (const [a, b] of choices.map(choice => main.replays?.[choice]).filter(pair => pair !== undefined)) {
    if (a >= live - 0.1 && a < live + 1.2) next.out = b
    else extra.push({ id: freshId([...clips, ...extra]), in: a, out: b, label: main.label, replay: true, check: '' })
  }
  return [...clips.slice(0, first), next, ...extra, ...clips.slice(last)]
}

/** Add an offered replay to the ones a goal plays, or take it out. The others keep their trims. */
export function toggleReplay(clips: TweakClip[], span: [number, number], choice: number): TweakClip[] {
  const using = replaysInUse(clips, span)
  const wanted = using.includes(choice) ? using.filter(i => i !== choice) : [...using, choice]
  const next = setReplays(clips, span, wanted)
  const before = clips.slice(span[0] + 1, span[1])
  const order = joined(clips[span[0]]) ? using.slice(1) : using
  const end = goals(next).find(([first]) => first === span[0])![1]
  const kept = next.slice(span[0] + 1, end).map(clip => {
    const old = order.findIndex(i => i >= 0 && clips[span[0]].replays![i][0] === clip.in)
    return old >= 0 ? before[old] : clip
  })
  return [...next.slice(0, span[0] + 1), ...before.filter((_, i) => order[i] === -1), ...kept, ...next.slice(end)]
}

/** Move one end of a clip to `to`, keeping it at least half a second long and inside the video. */
export function moveEdge(clips: TweakClip[], index: number, edge: Edge, to: number, duration: number): TweakClip[] {
  return clips.map((clip, i) => {
    if (i !== index) return clip
    if (edge === 'start') return { ...clip, check: '', in: round(Math.max(0, Math.min(to, clip.out - SHORTEST))) }
    const out = round(Math.min(duration || Infinity, Math.max(to, clip.in + SHORTEST)))
    const next = { ...clip, check: '', out }
    // with no replay joined on, the end of the clip is the end of the live action
    if (clip.live_out != null && (!joined(clip) || out <= clip.live_out)) next.live_out = out
    return next
  })
}

/** The camera change before or after an edge, set just clear of it like the automatic cuts. */
export function nextShot(shots: Shots, edge: Edge, from: number, direction: -1 | 1): number | null {
  const spots = shots.map(([out, begin]) => {
    return round(edge === 'start' ? begin + AFTER : out - BEFORE)
  }).sort((a, b) => a - b)
  return (direction > 0 ? spots.find(t => t > from + 0.1) : spots.findLast(t => t < from - 0.1)) ?? null
}

/** `t`, or the camera change beside it when one is within reach of a thumb. */
export function snapTo(shots: Shots, edge: Edge, t: number, reach = 0.3): number {
  const near = [nextShot(shots, edge, t + 0.1, -1), nextShot(shots, edge, t - 0.1, 1)]
    .filter((spot): spot is number => spot !== null && Math.abs(spot - t) <= reach)
  return near.length ? near.reduce((a, b) => Math.abs(a - t) <= Math.abs(b - t) ? a : b) : round(t)
}

/** What to play after a change: the first moments after a new start, or the last before a new end. */
export function preview(clip: TweakClip, edge: Edge): [number, number] {
  return edge === 'start' ? [clip.in, Math.min(clip.out, clip.in + 2.5)] : [Math.max(clip.in, clip.out - 2.5), clip.out]
}

/** The clip as it was cut automatically, or null when it still is or was made by hand. */
export function original(clips: TweakClip[], span: [number, number]): TweakClip[] | null {
  const main = clips[span[0]]
  if (!main.auto) return null
  const [start, live] = main.auto
  const reset = clips.map((clip, i) => i === span[0] ? { ...clip, in: start, out: live, live_out: live } : clip)
  const next = setReplays(reset, span, (main.replays ?? []).map((_, i) => i).slice(0, main.plays ?? 1))
  const key = (list: TweakClip[]) => list.map(clip => `${clip.in}-${clip.out}`).join()
  return key(next) === key(clips) ? null : next
}
