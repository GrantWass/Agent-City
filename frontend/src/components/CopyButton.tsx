import { useState } from 'react'

export function CopyButton({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  if (!text) return null
  return <button type="button" className="post-copy" onClick={async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1600) }
    catch { window.prompt(`Copy ${label.toLowerCase()}`, text) }
  }}>{copied ? 'Copied ✓' : label}</button>
}

/** The caption under a video that can be saved, with its copy button. */
export function CaptionBlock({ caption }: { caption?: string }) {
  if (!caption) return null
  return <div className="post-copyblock"><p className="post-caption"><span className="muted">Caption: </span>{caption}</p><CopyButton label="Copy caption" text={caption} /></div>
}
