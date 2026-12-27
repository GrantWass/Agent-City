# Running Agent City

See [README](README.md) for installation and [phone access](docs/remote-access.md) for private HTTPS access.

- Production: `npm run build && npm start` (UI and relay on port 3001).
- Development: `npm run dev` (UI on port 5173, proxied relay on port 3001).
- Configuration: copy `orchestrator/.env.example` to `orchestrator/.env` if overrides are needed.
- Login: authenticate each coding CLI on the laptop before starting a chat.
- Access: no pairing token; access is controlled by the network.
- Stop: Ctrl-C stops the relay and its agent processes. Closing the phone browser leaves the work running.
- Restart: registered project folders are retained; in-memory chats are cleared.
- Remote access: keep the laptop awake and use Tailscale Serve. No public tunnel is required.

The previous autonomous worker/routine service has been replaced by the relay. If you installed the old launchd service, rebuild and restart it; do not leave an old build running in parallel.
