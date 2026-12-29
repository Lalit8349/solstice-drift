<p align="center"><img src="logo.png" alt="Solstice Drift" width="460"/></p>

# Solstice Drift — 3D Off-Road Desert Drifting & 10-Player Racing

Built in **Unity 6 (URP, IL2CPP)** with platform-specific presets:
- **PC (`pc_aaa`)**: 4x MSAA, 4096 4-cascade soft shadows (`155m`), SSAO, HDRP-style skybox reflections, volumetric headlights, native IL2CPP.
- **Web (`web_style`)**: Browser WebGL with WebAudio multi-cylinder engine & SFX synthesizer (`SolsticeAudio.jslib`), 2-cascade shadows, high-FPS tuning.
- **Mobile (`mobile`)**: Auto-enabled touch steering/pedals UI, single-cascade shadows, `0.85x` render scale, works in mobile Chrome or native Android.

## Downloads
Grab the latest builds from **[Releases](../../releases)**:
- **`SolsticeDrift_Windows_IL2CPP.zip`** (`161.2 MB`) — Extract and run `SolsticeDrift.exe`.
- **`SolsticeDrift_WebGL.zip`** (`128.7 MB`) — Host on itch.io, Cloudflare Pages, or serve locally via `multiplayer_server/server.js`.

## 10-Player Cross-Platform Multiplayer
Zero npm dependencies (`Node.js >= 18`). Connects **PC**, **Mobile**, and **WebGL** players in the same 6-character Room Code!
- **Offline Wi-Fi / Hotspot:** No server needed — Host inside **MULTIPLAYER → OFFLINE WI-FI / LAN**.
- **Online Internet Play:** Deploy `multiplayer_server/` to Render.com (includes `render.yaml`), Railway, or Fly.io (includes `Dockerfile`).
