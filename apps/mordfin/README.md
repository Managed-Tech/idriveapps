# Mordfin — Jellyfin Client for BMW MGU (iDrive 7 & 8)

**Mordfin** is a native Jellyfin media client for BMW MGU head units (iDrive 7 and iDrive 8), built on the `idrive7-apps` 60 fps OpenGL ES 2 (`mgu-render/1`) kit.

## Features

- **Full Media Support**: Browse **Movies**, **TV Shows** (with Seasons & Episodes), and **Music** (Albums & Tracks), plus **Continue Watching**, **Next Up**, **Recently Added**, and **Search**.
- **Hardware-Composited Video (`mgu-render/1`)**: Streams transcoded H.264/AAC from Jellyfin through FFmpeg into a triple-buffered MGVF v1 I420 shared-memory buffer (`/dev/shm/mgu-video-mordfin`), composited directly on the Intel HD Graphics 505 GPU via `OP_VIDEO` (`MI_VIDEO`).
- **Audio Output**: Auto-detects PulseAudio (`ffmpeg -f pulse` / `pacat`) and ALSA (`ffmpeg -f alsa` / `aplay`) on the head unit.
- **Parked-Only Safety & Audio Driving Mode**: Monitors `Vehicle2.statusCarSpeed2` — when driving (> 3 km/h) with *Parked-only video* enabled (default), video automatically transitions to **Audio Driving Mode** at your current timestamp so movie/show audio keeps playing safely without distracting video.
- **Effortless In-Car Sign-In**:
  1. **Phone QR Web Setup**: Built-in mobile web portal on port `8097` with a scannable QR code on the iDrive screen.
  2. **Jellyfin Quick Connect**: One-tap 6-digit code displayed on screen with automatic polling.
  3. **On-Screen Keyboard**: Full touch + rotary controller keyboard with URL shortcuts (`http://`, `https://`, `192.168.`, `:8096`).
  4. **Config File**: Persistent `data/mordfin-config.json` (and optional `/var/opt/mordfin/config.json`).
- **Artwork & Watch Sync**: Pure-JS PNG decoder uploads Jellyfin posters/album art via `MI_IMAGE` with rounded corners, and syncs playback start/progress/stop back to Jellyfin.
- **Built-In Demo Library**: Explore every tab, player view, and driving-mode transition in the PC emulator before signing in.

## Build & Preview

```sh
python kit/tools/build.py mordfin
node kit/tools/emu.js mordfin
```

## MGU Runtime Notes

- Requires internet/LAN connectivity to your Jellyfin server (e.g., via `mgu-uplink`, phone hotspot, or USB Ethernet).
- For live video/audio decoding on the car, install an x86-64 static `ffmpeg` binary at `/var/opt/mgu-ffmpeg/ffmpeg`, `/var/opt/mordfin/ffmpeg`, or `/usr/local/bin/ffmpeg` (or set `ffmpegPath` in `mordfin-config.json`).
