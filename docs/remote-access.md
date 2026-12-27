# Phone access

Agent City runs on your laptop. Your phone is a browser client: coding credentials, tools, and file access stay on the laptop. The laptop must remain awake and connected to the internet for work to continue. Closing or locking the phone does not stop an agent turn.

## Recommended: a private Tailscale connection

1. Install Tailscale on your laptop and phone; sign both into your private tailnet.
2. Install and sign into the coding tools you intend to use on the laptop. Run each once in a terminal to confirm its account and project access. OpenCode requires **V2**; this integration was checked against **2.0.32**.
3. Build and start Agent City's production server using the commands in the main README. Keep `HOST=127.0.0.1`. Access is controlled by Tailscale; no app token is required. The production server serves both the UI and API on port `3001`.
4. On the laptop, run:

   ```sh
   tailscale serve --bg http://127.0.0.1:3001
   ```

5. Open the HTTPS address printed by Tailscale on the phone. Select a project folder on your laptop, choose a coding tool, and send your prompt. Bookmark the page or add it to your home screen.

The phone can be on another Wi-Fi network or cellular service. Tailscale Serve exposes the app to your tailnet, and supplies HTTPS. Restrict tailnet access to your own devices as appropriate. Use **Serve**, not a public Funnel or router port forwarding. Check `tailscale serve status`; remove the proxy with `tailscale serve reset` when it is no longer needed. Reset affects the device's existing Serve configuration, so inspect it first if you use Serve for other apps.

## Same Wi-Fi only

For direct LAN access, explicitly set `HOST=0.0.0.0` before starting it. Open `http://<laptop-LAN-IP>:3001` on the phone. The phone and laptop must share a network that permits peer access; guest Wi-Fi often blocks it. Anyone on that LAN who can reach this address can run agents. Prefer the private Tailscale HTTPS setup above.

## Connection behavior

The browser talks only to Agent City's origin, so the phone never needs to connect to a separate agent port. OpenCode runs behind the relay on an ephemeral loopback port with a generated password. Its session identifier is retained for subsequent turns; the selected project is sent as the native session location. Existing provider and project configuration remains owned by the coding tool.

OpenCode's native SSE stream is live-only, with no automatic replay. Agent City holds that connection on the laptop independently of the phone. If the native stream fails, the adapter reports the failure and attempts to interrupt the affected turn instead of silently pretending it completed. Reconnect the app and retry once the laptop is reachable. Laptop sleep or shutdown prevents execution; the app cannot wake it remotely.

## Sources

- [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)
- [Tailscale Serve command reference](https://tailscale.com/docs/reference/tailscale-cli/serve)
- [OpenCode V2 API](https://opencode.ai/docs/api)
- [OpenCode V1-to-V2 migration and authentication](https://opencode.ai/docs/migrate-v1)

## Install on your phone

Build with `npm run build`, then run `npm start` on the laptop. Use the private Tailscale HTTPS address from the instructions above.

- **iPhone:** open that address in Safari, use Share → Add to Home Screen, enable Open as Web App if offered, then Add. Open the new Agent City icon.
- **Android:** open the address in Chrome, use the menu → Install app / Add to Home screen. Open Agent City.

This is an installable web app, not an App Store download. It requires a reachable, awake laptop; there is no offline execution or background voice conversation.

## Voice and response formatting

Use **Dictate** above the composer, allow microphone access, review the transcript, then Send. The phone records a short clip and uploads it to the relay, which transcribes it on the laptop with `whisper.cpp` (`ffmpeg` and `whisper-cli` must be installed; the model defaults to `~/.agent-city/models/ggml-base.en.bin`, override with `WHISPER_MODEL`). Audio is not sent to a cloud speech service. If recording is unavailable, use the phone keyboard microphone.

Completed assistant text has **Read aloud** / **Stop reading** controls. The laptop generates MP3 audio with `say` + `ffmpeg` and the phone plays it; if the browser blocks autoplay, tap **Play audio** or the player. If laptop audio generation fails, the phone's built-in speech voice is used as a fallback. Playback is tap-initiated, not an automatic hands-free voice mode. Code blocks are omitted from spoken output. Phone lock/background playback and voice quality depend on the browser and OS.

All three native adapters translate output into common text, tool activity, approval, status, and error events. Text supports Markdown headings, lists, links, fenced code, GitHub-style tables, strikethrough, and task lists. Wide code and tables scroll horizontally. Tool activity is expandable and approvals remain actionable. This is not a complete renderer for every native feature: structured question forms fall back to chat, and rich attachments, interactive artifacts, and syntax highlighting are not implemented.

References: [Apple home-screen web apps](https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26), [Web Speech synthesis](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis).

## Videos from Socca and other projects

Open **Videos** in Agent City's navigation to play or download renders on your phone. Socca's `out` folder is discovered at `~/Documents/GitHub/studio/apps/socca` (override the project location with `SOCCA_DIR`). Other projects added to Agent City contribute videos from their own `out` folders, including subfolders up to five levels deep. MP4, MOV, M4V, and WebM files are listed newest first; actual playback depends on the phone's codec support. Empty files and symlinks are skipped. Wait for a render to finish before downloading it.

The list refreshes every 15 seconds while visible, or immediately with **Refresh**. **Save to Photos** is the primary action on browsers with file sharing. Tap it to load the video; the share sheet opens immediately if the browser still permits it, otherwise tap **Save to Photos — ready**. Choose **Save Video** in the iPhone share sheet. The app cannot select that destination or verify that Photos saved it. Under **More options**, **Download to Files** saves a file and **Open video** opens browser playback. Preparing loads the video into memory; use Download to Files for large videos. Transfers use your existing private Agent City connection and require the laptop to stay awake. No separate Socca server is needed.

TikTok renders are also discovered automatically from `~/Documents/GitHub/studio/apps/physics/out` (override the project location with `TIKTOK_DIR`). Filter by project in Videos. Labels use saved render titles, scenes, and variants when available; Socca uses saved captions or its current player selection, with the label source displayed. Filename-based labels identify races, softness comparisons, ring escapes, and melody simulations. Files are not renamed.

**Delete from computer** opens a confirmation naming the exact video. Confirming permanently removes that video only; captions, metadata, and source footage remain. Download first to keep a copy. The server rejects deletion if the file has changed since it was listed; refresh and review it again.

Videos show cached JPEG thumbnails selected from their opening frames. Transfers always use the original video at full quality. Save to Photos shows transfer percentage once download begins. Actual transfer speed depends on the phone/laptop connection.
