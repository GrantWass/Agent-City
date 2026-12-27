import { useEffect, useRef, useState } from 'react'

export function speechText(text: string) {
  return text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' Code block omitted. ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, 'link')
    .replace(/^[\s]*[>#*-]+\s?/gm, '').replace(/[`*_~|]/g, '').trim()
}
function deviceSpeech() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
}
function speechChunks(text: string, limit = 240) {
  const chunks: string[] = []
  let current = ''
  for (const word of text.split(/(\s+)/)) {
    if ((current + word).length > limit) {
      if (current.trim()) chunks.push(current.trim())
      current = word
    } else current += word
  }
  if (current.trim()) chunks.push(current.trim())
  return chunks
}
function speakOnDevice(text: string, done: () => void, failed: (message: string) => void) {
  const synth = window.speechSynthesis
  synth.cancel()
  const chunks = speechChunks(text)
  const voices = synth.getVoices()
  const voice = voices.find(item => item.localService && item.lang.toLowerCase().startsWith('en'))
    ?? voices.find(item => item.lang.toLowerCase().startsWith('en'))
  let started = false, stopped = false, finished = 0
  // Some browsers expose speech synthesis but silently refuse to start it.
  const timer = setTimeout(() => { if (!started && !stopped) { stopped = true; synth.cancel(); failed('The device voice did not start.') } }, 2000)
  const stop = () => { stopped = true; clearTimeout(timer); synth.cancel() }
  // Queue every chunk inside the tap so iOS keeps its user-gesture permission.
  for (const chunk of chunks) {
    const utterance = new SpeechSynthesisUtterance(chunk)
    if (voice) utterance.voice = voice
    utterance.lang = voice?.lang || 'en-US'
    utterance.onstart = () => { if (stopped) return; started = true; clearTimeout(timer) }
    utterance.onend = () => {
      if (stopped) return
      finished++
      if (finished >= chunks.length) { clearTimeout(timer); done() }
    }
    utterance.onerror = event => {
      if (stopped || event.error === 'canceled' || event.error === 'interrupted') return
      stopped = true; synth.cancel(); clearTimeout(timer); failed('The device voice could not read this reply.')
    }
    synth.speak(utterance)
  }
  return stop
}
export function ReadAloud({ text }: { text: string }) {
  const [source, setSource] = useState('')
  const [loading, setLoading] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [notice, setNotice] = useState('')
  const audio = useRef<HTMLAudioElement>(null)
  const url = useRef('')
  const autoplay = useRef(false)
  const controller = useRef<AbortController | null>(null)
  const stopSpeech = useRef<() => void>(() => {})
  useEffect(() => {
    const stop = () => { audio.current?.pause(); stopSpeech.current(); stopSpeech.current = () => {}; setSpeaking(false) }
    window.addEventListener('agent-city-stop-audio', stop)
    return () => { window.removeEventListener('agent-city-stop-audio', stop); controller.current?.abort(); stopSpeech.current(); window.speechSynthesis?.cancel(); if (url.current) URL.revokeObjectURL(url.current) }
  }, [])
  useEffect(() => {
    if (!source || !autoplay.current) return
    autoplay.current = false
    const player = audio.current
    if (!player) return
    void player.play().then(() => setNotice('')).catch(() => setNotice('Audio ready. Tap Play.'))
  }, [source])
  async function generate(fallback = false) {
    const prose = speechText(text)
    if (!prose) { setNotice('There is no text to read.'); return }
    setNotice(''); setLoading(true); autoplay.current = true
    const request = new AbortController(); controller.current = request
    try {
      const response = await fetch('/api/voice/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: prose.slice(0, 12000) }), signal: request.signal })
      if (!response.ok) throw new Error(response.status === 404 ? 'The relay is running an older build. Restart it to use voice.' : (await response.json()).error || 'Could not create audio.')
      const blob = await response.blob()
      if (request.signal.aborted) return
      if (url.current) URL.revokeObjectURL(url.current)
      url.current = URL.createObjectURL(blob); setSource(url.current)
      setNotice(prose.length > 12000 ? 'Audio ready for the first 12,000 characters. Tap Play.' : 'Audio ready. Tap Play.')
    } catch (error) {
      if (request.signal.aborted) return
      if (!fallback && deviceSpeech()) {
        // The laptop could not generate audio; try the phone's own voice as a last resort.
        setNotice('')
        setSpeaking(true)
        stopSpeech.current = speakOnDevice(prose, () => { stopSpeech.current = () => {}; setSpeaking(false) }, message => {
          stopSpeech.current = () => {}; setSpeaking(false); setNotice(message)
        })
      } else setNotice((error as Error).message)
    } finally { if (!request.signal.aborted) setLoading(false) }
  }
  function read() {
    if (speaking) { stopSpeech.current(); stopSpeech.current = () => {}; setSpeaking(false); return }
    if (source) { void audio.current?.play(); return }
    void generate()
  }
  return <div className="read-aloud-controls"><button className="read-aloud" type="button" disabled={loading} aria-pressed={speaking} onClick={read}>{loading ? 'Creating audio on laptop…' : speaking ? 'Stop reading' : source ? 'Play audio' : 'Read aloud'}</button>{source && <audio ref={audio} controls preload="metadata" src={source} aria-label="Spoken response" onPlay={event => {
    const current = event.currentTarget
    // Pause other players, keeping the tapped native player active.
    document.querySelectorAll('audio').forEach(player => { if (player !== current) player.pause() })
    setNotice('')
  }} onError={() => { setSource(''); setNotice('Audio could not load. Tap Read aloud to retry.') }} />}{notice && <p role="status" className="voice-notice">{notice}</p>}</div>
}
