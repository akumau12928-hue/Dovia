# Dovia

**A personal 3-in-1 media downloader project for video, audio, and images.** Dovia is being developed to bring these media download workflows into one simple, responsive web interface.

> **Current status:** Video downloading is available. Audio-only and image downloading are planned features and are not implemented in this version yet.

## Project Direction

| Media type | Status | Notes |
|---|---|---|
| Video | Available | Inspect supported links, choose a quality, and download an MP4 file. |
| Audio | Planned | Audio-only extraction and download. |
| Image | Planned | Single-image and multi-image/carousel downloads. |

The 3-in-1 direction describes the project's roadmap, not a claim that all three download types are already available.

## Current Features

- **Supported video platforms** — YouTube, TikTok, and Instagram.
- **Responsive interface** — Designed for desktop and mobile devices.
- **Video inspection** — Retrieves video information and available formats before downloading.
- **Quality selection** — Choose between standard Download and Download HD.
- **Download progress** — Displays download status, progress, speed, and estimated time.
- **Download queue** — Manages download jobs on the server.
- **Automatic browser delivery** — Streams the resulting MP4 file directly to the browser.
- **Temporary file cleanup** — Removes temporary video files after a successful HTTP transfer.
- **URL validation** — Rejects unsupported platforms, arbitrary hosts, and local addresses.
- **Optional access key** — Protects the API when accessing the application over a network.

## Supported Video Platforms

| Platform | Supported content |
|---|---|
| YouTube | Videos, Shorts, and supported live URLs |
| TikTok | Supported public video URLs |
| Instagram | Supported public posts and Reels |

Platform availability may change depending on the source platform, video restrictions, and extractor compatibility.

## Tech Stack

- **Backend:** Node.js, Express
- **Frontend:** HTML, CSS, JavaScript
- **Video extraction:** yt-dlp and the existing scraper/fallback logic
- **Media processing:** FFmpeg
- **Media validation:** FFprobe
- **Testing:** Node.js built-in test runner

Audio-only and image download engines may be added in a future update. They are not required by the current version.

## Requirements

Before running Dovia, make sure you have:

- Node.js 22 or newer
- npm
- yt-dlp
- FFmpeg
- FFprobe

The complete FFmpeg package is required for media processing and audio/video validation.

On Windows, `setup-ytdlp.bat` can help download yt-dlp and check or install FFmpeg.

## Installation

### 1. Clone the repository

The GitHub repository is currently named `DownVid`:

```bash
git clone https://github.com/akumau12928-hue/DownVid.git
cd DownVid
```

### 2. Set up yt-dlp and FFmpeg

On Windows, run:

```bat
setup-ytdlp.bat
```

Make sure `yt-dlp.exe`, `ffmpeg.exe`, and `ffprobe.exe` are available in the project directory or system PATH.

### 3. Install dependencies

```bash
npm ci
```

### 4. Configure environment variables

Copy the example configuration:

```bat
copy .env.example .env
```

The default configuration runs the application locally. Set `DOVIA_ACCESS_KEY` to a random value of at least 24 characters when using the application over a network. For compatibility with existing local configurations, the server also accepts the previous `DOWNVIDEO_ACCESS_KEY` variable; new setups should use `DOVIA_ACCESS_KEY`.

### 5. Run checks and tests

```bash
npm run check
npm test
```

### 6. Start the application

```bash
npm start
```

Open the application in your browser:

```text
http://127.0.0.1:3000
```

## Configuration

Dovia supports the following environment variables:

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Server bind address |
| `PORT` | `3000` | Server port |
| `DOVIA_ACCESS_KEY` | Empty | Optional API access key; required for non-loopback and production use |
| `MAX_CONCURRENT_DOWNLOADS` | `1` | Maximum active downloads |
| `MAX_QUEUE_SIZE` | `8` | Maximum waiting jobs |
| `MAX_CONCURRENT_INSPECTIONS` | `2` | Maximum concurrent inspections |
| `INSPECT_TTL_MINUTES` | `20` | Inspection expiration time |
| `DOWNLOAD_TTL_MINUTES` | `30` | Temporary download expiration time |

For network access, set `HOST=0.0.0.0` and configure a random `DOVIA_ACCESS_KEY` of at least 24 characters. Do not expose the application to an untrusted network without appropriate security measures.

## Temporary File Handling

Video files are temporarily stored in the server's `downloads/` directory.

1. The server downloads and processes the selected video.
2. The resulting MP4 file is validated using FFprobe.
3. The server streams the MP4 file to the user's browser.
4. After the HTTP response finishes and the source file stream closes, the temporary file is deleted.
5. Expired or abandoned temporary files are handled by the cleanup process.

The browser and operating system handle the final download location on the user's device. Audio and image cleanup flows will be documented when those features are implemented.

## Testing

Run the automated test suite:

```bash
npm test
```

The current tests cover:

- Supported video URL validation.
- Rejection of unsupported hosts and invalid URLs.
- API inspection and download job handling.
- Download progress and MP4 response delivery.
- Temporary video file cleanup after a completed transfer.

Automated tests do not replace live testing against external video platforms.

## Project Structure

```text
Dovia/
├── public/
│   ├── app.js
│   ├── index.html
│   └── styles.css
├── test/
│   └── server.test.js
├── .env.example
├── .gitignore
├── aio.js
├── package.json
├── package-lock.json
├── README.md
├── server.js
└── setup-ytdlp.bat
```

The `downloads/` directory is created automatically at runtime and is intentionally excluded from Git.

## Notes

- Dovia is an independent personal project developed for learning and personal use.
- Some videos may be unavailable due to platform restrictions, regional limitations, or login requirements.
- Clipboard access may require HTTPS or localhost. Manual paste is available when browser permissions are restricted.
- Never commit `.env`, access keys, personal cookies, downloaded media, or other sensitive files to GitHub.

## Disclaimer

Dovia is an independent project and is not affiliated with YouTube, TikTok, or Instagram.

Users are responsible for ensuring that their downloads comply with applicable copyright laws and the terms of service of the platforms involved.
