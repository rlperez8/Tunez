# YouTube Audio Backend

Small Rust backend that accepts a YouTube URL, downloads the audio into a folder on disk, and keeps a simple JSON music library for the phone app.

## Requirements

- Rust
- `yt-dlp` installed and available on your `PATH`
- `ffmpeg` installed and available on your `PATH` if you want audio conversion such as `mp3`

## Run

```powershell
cd youtube_audio_backend
cargo run
```

Optional environment variables:

- `HOST` default: `0.0.0.0`
- `PORT` default: `3000`
- `DOWNLOAD_DIR` default: `downloads`
- `YT_DLP_BIN` default: `yt-dlp`
- `FFMPEG_BIN` optional path passed to `yt-dlp --ffmpeg-location`

## API

`POST /download`

Example request:

```json
{
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "audio_format": "mp3"
}
```

Example `curl`:

```powershell
curl.exe -X POST http://127.0.0.1:3000/download `
  -H "Content-Type: application/json" `
  -d "{\"url\":\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\",\"audio_format\":\"mp3\"}"
```

Example response:

```json
{
  "track": {
    "id": "7f5a6d8d-2a43-4ec2-b873-2db24db5dba5",
    "title": "Some Title",
    "source_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "audio_format": "mp3",
    "output_dir": "downloads\\7f5a6d8d-2a43-4ec2-b873-2db24db5dba5",
    "saved_files": [
      "downloads\\7f5a6d8d-2a43-4ec2-b873-2db24db5dba5\\Some Title [abc123].mp3"
    ],
    "added_at_unix": 1774560000
  }
}
```

`GET /tracks`

Returns the saved music list from `downloads/library.json`.

`GET /health`

Returns basic status plus whether `yt-dlp` is reachable.

## Phone app

There is also an Expo app in `../music_phone_app` that talks to this backend.

Run the backend first:

```powershell
cd youtube_audio_backend
cargo run
```

Then start the phone app from the sibling folder and point it at your computer's LAN IP with port `3000`.
