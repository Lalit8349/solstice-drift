# Solstice Drift — 10-Player Cross-Platform Multiplayer Guide

Zero external npm dependencies (`Node.js >= 18`). Connects **PC (.exe)**, **Mobile (Android/iOS/Browser)**, and **WebGL Browser** players into the **same 10-player room**.

## 1. Offline Wi-Fi / Hotspot (Zero Internet, Zero Server Needed)
Works between PC and Mobile on the same Wi-Fi or phone hotspot:
1. On Host: open **MULTIPLAYER (10P)** → **OFFLINE WI-FI / LAN** → click **HOST WI-FI / LAN ROOM**.
2. On Friends' devices: open **OFFLINE WI-FI / LAN** → click **JOIN** on the auto-discovered room (or type the Host IP shown, e.g. `192.168.1.2`, and click **JOIN IP**).
3. Host picks track (**Goa Sunset Coast** or **Outer Limits 3.4 km**) → clicks **START RACE (3-2-1-GO)**.
- Uses raw UDP broadcast discovery (`47777`) + direct `30 Hz` 42-byte binary relay (`47778`) for minimal `~1–3 ms` latency.

## 2. Same Wi-Fi Including Web Browser Players (PC + Mobile + Web)
1. Double-click `start_server.bat` (or run `node server.js`).
2. Phone / laptop browser players open **`http://<HOST_LAN_IP>:8765/`** (e.g. `http://192.168.1.2:8765/`).
3. PC `.exe` players set Server URL in **ONLINE ROOM** tab to `ws://<HOST_LAN_IP>:8765`.
4. One player clicks **CREATE ONLINE ROOM** → shares the **6-character Room Code** → up to 9 friends join!
   - PC/Mobile clients automatically upgrade to raw UDP port `8766` while WebGL browsers use WebSocket (`TCP_NODELAY`) in the **exact same room**.

## 3. Global Online Play Over the Internet (Anywhere)
Deploy this `multiplayer_server/` folder to any host supporting WebSockets (Render, Railway, Fly.io, DigitalOcean, VPS) using the included `Dockerfile`:
- Set Server URL in the game to `wss://<your-deployed-domain>` (e.g. `wss://solstice-drift.onrender.com`).
- Share the 6-character Room Code with friends worldwide!

## 4. Mobile APK Note
`AndroidSupport` was not installed in Unity Hub on this machine when built, so:
- **Mobile players can play immediately** via the WebGL build in Chrome/Safari with the built-in **Touch UI** (`Menu → Touch UI: ON`, auto-enabled on native mobile builds).
- To export a native Android `.apk`, install **Android Build Support** for Unity `6000.7.1f1` in Unity Hub and build `Assets/Scenes/Main.unity` (touch controls & `mobile` graphics preset activate automatically via `#if UNITY_ANDROID`).
