# TapeDrop

Phone app for sending YouTube URLs to the Rust backend and viewing the downloaded music list.

## What it does

- lets you save your backend URL on the phone
- sends a YouTube URL to `POST /download`
- refreshes and displays the library from `GET /tracks`

## Requirements

- Expo Go on your phone
- your phone and computer on the same Wi-Fi network
- `yt-dlp` and `ffmpeg` working in the Rust backend

You do not need to replace your system Node install just to start this app here. The project includes a script that runs Expo through a temporary Node 20 binary from `npx`.

## Run

```powershell
cd music_phone_app
npm install
npm run start:node20
```

Then:

1. Open Expo Go on your phone.
2. Scan the QR code from the terminal.
3. In the app, enter your computer's backend URL, for example `http://192.168.1.23:3000`.
4. Paste a YouTube URL and tap `Add to music list`.

If Expo has trouble connecting over your network, try:

```powershell
npm run start:node20 -- --tunnel
```

## Find your computer IP on Windows

```powershell
ipconfig
```

Look for your Wi-Fi adapter's IPv4 address and use that with port `3000`.
