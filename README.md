# Dovia

**Dovia is a simple, self-hosted web-based video downloader.** Paste a supported video link, inspect the available options, choose a quality, and download the MP4 file through your browser.

**Current release: v1.2.0 — UI/UX Improvement.**

> **Current status:** Video downloading is available. Audio-only and image downloading are planned for later releases.

## What Is Improved in v1.2.0

This release simplifies the interface while keeping the tested video-download flow intact:

- Removed the oversized product introduction and repeated how-to/platform sections.
- Made the main action clearer: paste a link, inspect available qualities, and download.
- Reduced visual clutter and tightened the layout for desktop and mobile screens.
- Kept server status, access-key entry, video details, download progress, and cancellation visible when needed.
- Improved keyboard focus visibility and respects reduced-motion preferences.

The downloader API, yt-dlp selection behavior, FFmpeg processing, job polling, and file delivery flow are unchanged from v1.1.0.

## What Is Improved in v1.1.0

This stability update focuses on the existing video-download workflow:

- Network inspection requests have configurable time limits and support cancellation.
- Temporary download paths are unique, and completed files are committed without overwriting existing files.
- The browser retries temporary progress-polling failures instead of immediately losing status updates.
- Temporary download artifacts are cleaned up after processing, with stale-file cleanup at startup and periodically.
- Queue cancellation, failed-download recovery, output validation, and the Windows Node.js version check have automated coverage.

## How It Works

1. Paste a supported video URL into Dovia.
2. Dovia inspects the video and displays available download options.
3. Choose a quality and download the MP4 file.

The goal is to keep this workflow straightforward. Dovia does not require an account or a database.

## Features

- **Supported platforms** — YouTube, TikTok, and Instagram public video URLs supported by the available extractors.
- **Video inspection** — Retrieves video information and available formats before downloading.
- **Quality selection** — Choose between the available standard and HD options.
- **Download progress** — Displays job status, progress, speed, and estimated time.
- **Server-side queue** — Handles download jobs with configurable limits.
- **Browser delivery** — Streams the validated MP4 file to the browser as an attachment.
- **Inspection timeout and cancellation** — Bounds network requests and stops inspections when the client disconnects.
- **Reliable progress polling** — Retries temporary network and server errors with an increasing delay; permanent client errors are not retried.
- **Collision-safe filenames** — Uses unique temporary paths and avoids overwriting an existing completed download.
- **Media validation** — Uses FFprobe to verify that the resulting file contains both video and audio streams.
- **Temporary file cleanup** — Removes temporary download artifacts after processing and cleans up stale Dovia temporary files older than 24 hours at startup and periodically while the server runs.
- **URL validation** — Rejects unsupported hosts, invalid video URLs, and local addresses.
- **Optional access key** — Adds access control when the application is used beyond the local machine.

Platform availability may change depending on source-platform restrictions, regional availability, and extractor compatibility. Automated tests do not replace live checks against the external platforms.

## Requirements

- Node.js 22 or newer
- npm
- yt-dlp
- FFmpeg
- FFprobe

The complete FFmpeg package is required. FFmpeg and FFprobe must be available in the project directory or system `PATH`.

On Windows, `setup-ytdlp.bat` can download or update yt-dlp, check FFmpeg, attempt installation through Windows Package Manager, and verify the minimum Node.js version.

## Installation

### 1. Clone the repository

The repository URL currently uses the name `DownVid`:

```bash
git clone https://github.com/akumau12928-hue/DownVid.git
cd DownVid
```

### 2. Set up the media tools (Windows)

Run:

```bat
setup-ytdlp.bat
```

Make sure `yt-dlp.exe`, `ffmpeg.exe`, and `ffprobe.exe` are available in the project directory or system `PATH`.

### 3. Install Node.js dependencies

```bash
npm ci
```

### 4. Configure environment variables

Copy the example configuration:

```bat
copy .env.example .env
```

The default configuration binds the server to `127.0.0.1`, so it is accessible only from the same computer. For access over a LAN, configure `HOST=0.0.0.0` and set `DOVIA_ACCESS_KEY` to a random value of at least 24 characters. Keep the real `.env` file private; it is excluded from Git by `.gitignore`.

For compatibility with older local configurations, the server also accepts `DOWNVIDEO_ACCESS_KEY`. New configurations should use `DOVIA_ACCESS_KEY`.

### 5. Run checks and tests

```bash
npm run check
npm test
```

### 6. Start Dovia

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
| `HOST` | `127.0.0.1` | Server bind address. Use `0.0.0.0` for LAN access. |
| `PORT` | `3000` | Server port. |
| `DOVIA_ACCESS_KEY` | Empty | Optional API access key. Use a random value of at least 24 characters for LAN access. |
| `MAX_CONCURRENT_DOWNLOADS` | `1` | Maximum number of active downloads. |
| `MAX_QUEUE_SIZE` | `8` | Maximum number of waiting jobs. |
| `MAX_CONCURRENT_INSPECTIONS` | `2` | Maximum number of concurrent inspections. |
| `INSPECT_TTL_MINUTES` | `20` | Inspection expiration time. |
| `DOWNLOAD_TTL_MINUTES` | `30` | Temporary download job expiration time. |
| `TRUST_PROXY` | `0` | Set to `1` only when Dovia is behind a trusted reverse proxy. |

Do not expose the application to an untrusted network without appropriate access control and network protections.

## Temporary File Handling

Dovia stores temporary download artifacts in the server's `downloads/` directory. The directory is created automatically when needed and is excluded from Git.

- Each download uses a unique temporary path to avoid collisions.
- The resulting MP4 is validated with FFprobe before it is marked as completed.
- A completed file is streamed to the browser as an attachment.
- The temporary MP4 and related yt-dlp artifacts are removed after the transfer is finished.
- At startup and periodically while the server runs, Dovia removes only recognized Dovia temporary artifacts older than 24 hours.
- Completed files and unrelated files are not removed by the stale-file cleanup routine.

The browser and operating system handle the final download location on the user's device.

## Testing

Run the automated test suite with Node.js' built-in test runner:

```bash
npm test
```

The release test suite contains 25 tests covering:

- Short-link request timeouts and cancellation.
- Media verification timeouts and cancellation.
- Collision-safe download filenames and concurrent downloads.
- Cleanup of yt-dlp sidecar and intermediate files.
- Polling retries for temporary errors and handling of permanent errors.
- Supported video URL validation and rejection of unsupported or local URLs.
- API inspection, queue handling, progress, file delivery, and client-disconnect cancellation.
- Queue-full behavior, queued and running job cancellation, failed-download recovery, and output validation.
- Windows setup validation for the minimum Node.js version.
- Startup cleanup of stale temporary files while preserving completed and unrelated files.

Run the JavaScript syntax checks with:

```bash
npm run check
```

Automated tests do not replace live testing against YouTube, TikTok, or Instagram.

## Project Structure

```text
Dovia/
├── public/
│   ├── app.js
│   ├── index.html
│   ├── polling.js
│   └── styles.css
├── test/
│   ├── aio.test.js
│   ├── download.test.js
│   ├── polling.test.js
│   ├── server.test.js
│   ├── setup.test.js
│   └── temp-cleanup.test.js
├── .env.example
├── .gitignore
├── aio.js
├── package.json
├── package-lock.json
├── README.md
├── server.js
├── setup-ytdlp.bat
└── temp-cleanup.js
```

The following local files and folders are intentionally not included in release packages or Git: `.env`, `.git/`, `node_modules/`, `downloads/`, downloaded media, and locally installed media-tool executables.

## Notes

- Dovia is an independent personal project developed for learning and personal use.
- Some videos may be unavailable because of platform restrictions, regional limitations, privacy settings, or login requirements.
- Clipboard access may require HTTPS or localhost. Manual paste remains available when browser permissions are restricted.
- Never commit `.env`, access keys, personal cookies, downloaded media, or other sensitive files to GitHub.

## Disclaimer

Dovia is an independent project and is not affiliated with YouTube, TikTok, or Instagram.

Users are responsible for ensuring that their downloads comply with applicable copyright laws and the terms of service of the platforms involved.
