import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'
import type { Shots, TweakClip } from './soccaTweak'

/** Evenly spaced pictures of a video on one sheet, and where its camera changes. */
export type StillSheet = { src: string; step: number; count: number; columns: number; rows: number; shots?: Shots; duration?: number }

export function stillAt(stills: StillSheet, i: number): CSSProperties {
  const url = `/api/socca/media?path=${encodeURIComponent(stills.src)}`
  return { backgroundImage: `url("${url}")`, backgroundSize: `${stills.columns * 100}% ${stills.rows * 100}%`,
    backgroundPosition: `${stills.columns > 1 ? (i % stills.columns) / (stills.columns - 1) * 100 : 0}% ${stills.rows > 1 ? Math.floor(i / stills.columns) / (stills.rows - 1) * 100 : 0}%` }
}

/** Plays pieces of a video back to back, the way the finished one will. */
export function usePlayer(video: RefObject<HTMLVideoElement | null>) {
  const queue = useRef<[number, number][]>([])
  const [playing, setPlaying] = useState(false)
  const seek = (t: number) => { const v = video.current; if (v) { queue.current = []; v.pause(); v.currentTime = t } }
  const play = (parts: [number, number][]) => {
    const v = video.current
    if (!v || !parts.length) return
    queue.current = [...parts]; v.currentTime = parts[0][0]; void v.play().catch(() => {})
  }
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const watch = () => {
      const v = video.current
      const part = queue.current[0]
      if (v && part && !v.seeking && v.currentTime >= part[1] - 0.02) {
        queue.current.shift()
        if (queue.current.length) v.currentTime = queue.current[0][0]
        else v.pause()
      }
      frame = requestAnimationFrame(watch)
    }
    frame = requestAnimationFrame(watch)
    return () => cancelAnimationFrame(frame)
  }, [playing, video])
  return { seek, play, playing: { onPlay: () => setPlaying(true), onPause: () => setPlaying(false) } }
}

// One side's clips as shown right now. A tweak appears at once and is saved behind it; taps that
// come faster than the saves are folded into the next one, so the last tap always wins.
export function useClipList<C extends TweakClip>(stored: C[], send: (clips: TweakClip[]) => Promise<unknown>, refresh: () => void, onError: (message: string) => void) {
  const [local, setLocal] = useState<TweakClip[] | null>(null)
  const [past, setPast] = useState<TweakClip[][]>([])
  const waiting = useRef<TweakClip[] | null>(null)
  const saving = useRef(false)
  const saved = JSON.stringify(stored)
  useEffect(() => { if (!saving.current) setLocal(null) }, [saved])
  const clips = (local ?? stored) as C[]

  const save = async (next: TweakClip[]) => {
    setLocal(next)
    waiting.current = next
    if (saving.current) return
    saving.current = true
    try {
      while (waiting.current) {
        const sending: TweakClip[] = waiting.current
        waiting.current = null
        await send(sending)
      }
    } catch (e) {
      waiting.current = null
      setLocal(null); setPast([])
      onError(`That change was not saved: ${(e as Error).message}`)
    } finally {
      saving.current = false
      refresh()
    }
  }
  return {
    clips, canUndo: past.length > 0,
    change: (next: TweakClip[]) => { setPast(list => [...list.slice(-29), clips]); void save(next) },
    undo: () => { const last = past.at(-1); if (last) { setPast(past.slice(0, -1)); void save(last) } },
  }
}
