import { useEffect, useRef, useState } from 'react'

export function Dictation({ onText }: { onText: (text: string) => void }) {
  const [state, setState] = useState<'idle' | 'starting' | 'recording' | 'transcribing'>('idle')
  const [notice, setNotice] = useState('')
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const alive = useRef(true)
  const upload = useRef<AbortController | null>(null)
  const onTextRef = useRef(onText)
  onTextRef.current = onText
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false; clearTimeout(timer.current); upload.current?.abort()
      if (recorder.current) { recorder.current.onstop = null; recorder.current.ondataavailable = null; recorder.current.onerror = null; if (recorder.current.state !== 'inactive') recorder.current.stop() }
      stream.current?.getTracks().forEach(track => track.stop())
    }
  }, [])
  async function toggle() {
    if (recorder.current?.state === 'recording') { recorder.current.stop(); return }
    if (state !== 'idle') return
    setNotice(''); setState('starting')
    window.dispatchEvent(new Event('agent-city-stop-audio'))
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!alive.current) { media.getTracks().forEach(track => track.stop()); return }
      stream.current = media
      const mimeType = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type))
      if (!mimeType) throw new Error('This browser cannot record supported audio. Use your keyboard microphone.')
      const recording = new MediaRecorder(media, { mimeType })
      recorder.current = recording
      const chunks: Blob[] = []
      recording.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
      recording.onerror = () => {
        recording.onstop = null; clearTimeout(timer.current); media.getTracks().forEach(track => track.stop())
        setState('idle'); setNotice('Recording was interrupted. Tap Dictate to try again.')
      }
      recording.onstop = async () => {
        clearTimeout(timer.current); media.getTracks().forEach(track => track.stop()); recorder.current = null
        if (!alive.current) return
        setState('transcribing')
        const controller = new AbortController(); upload.current = controller
        try {
          const response = await fetch('/api/voice/transcribe', { method: 'POST', headers: { 'Content-Type': mimeType }, body: new Blob(chunks, { type: mimeType }), signal: controller.signal })
          const result = await response.json()
          if (!response.ok) throw new Error(response.status === 404 ? 'The relay is running an older build. Restart it to use dictation.' : result.error || 'Transcription failed. Try again.')
          if (alive.current) { if (result.text?.trim()) onTextRef.current(result.text.trim()); else setNotice('No speech detected. Please try again.') }
        } catch (error) { if (alive.current && !controller.signal.aborted) setNotice((error as Error).message) }
        finally { if (alive.current) setState('idle') }
      }
      recording.start(); setState('recording')
      timer.current = setTimeout(() => { if (recording.state === 'recording') recording.stop() }, 90_000)
    } catch (error) {
      stream.current?.getTracks().forEach(track => track.stop())
      if (alive.current) { setState('idle'); setNotice((error as Error).name === 'NotAllowedError' ? 'Allow microphone access for this site in Safari, then tap Dictate again.' : (error as Error).message) }
    }
  }
  const supported = !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined'
  return <div className="voice-controls">{supported ? <button type="button" disabled={state === 'starting' || state === 'transcribing'} aria-pressed={state === 'recording'} onClick={() => void toggle()}>{state === 'recording' ? 'Stop & transcribe' : state === 'transcribing' ? 'Transcribing on laptop…' : state === 'starting' ? 'Opening microphone…' : 'Dictate'}</button> : <span>Use your keyboard microphone to dictate.</span>}{state === 'recording' && <span role="status">Recording · up to 90 seconds</span>}{notice && <span role="status">{notice}</span>}</div>
}
