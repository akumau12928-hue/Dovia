# Dovia

**Dovia is a simple, lightweight, self-hosted personal media downloader.** Paste a supported link, inspect it, and Dovia automatically detects whether the post contains images or video. Video links retain the existing quality and audio options; image posts show individual downloads and a ZIP option for multi-image posts.

**Latest release: v1.4.0 — Image Downloader (21 December 2026).**

See [`CHANGELOG.md`](CHANGELOG.md) for the release history.

> **Workflow:** Paste Link → Inspect → Dovia detects the media type → download the available media. There is no initial Video/Audio/Image mode selector.

## What Is New in v1.4.0

This release adds image downloading for public Instagram and TikTok image posts while preserving the existing video and audio workflow:

- Instagram public posts and carousels are inspected with `parth-dl` without requiring an Instagram login or browser cookies.
- TikTok photo posts and slideshows are inspected with `gallery-dl`.
- After Inspect, Dovia shows image previews and a separate Download action for each image.
- Multi-image posts also show **Download semua (ZIP)**. Single-image posts do not need a ZIP action.
- Dovia downloads the full image collection once, validates every image, and prepares the ZIP for multi-image posts. The selected image or ZIP is then sent to the browser.
- Image files keep their original JPG, JPEG, PNG, WEBP, or GIF format. Dovia does not resize or recompress them. Individual image downloads use the creator username as the filename prefix (for example, `username_01.jpg`), and the ZIP archive is named `username.zip`. Filenames are sanitized for safe use across operating systems while retaining the original image extension.
- Public content only. Private or login-restricted posts cannot be downloaded without authentication and are not supported. Instagram carousels that mix photos and videos are currently rejected; image-only posts and carousels are supported.
- Image downloader processes use timeouts, cancellation, output limits, and isolated temporary directories. Stale image-job directories are cleaned up after 24 hours.
- The existing YouTube/TikTok video and audio behavior remains in place. Audio remains MP3 at 192 kbps and is available only for YouTube and TikTok.

### Extractor tools

| Platform and content | Extractor | Purpose |
|---|---|---|
| Instagram image posts and carousels | `parth-dl` + Dovia CDN fetch | Reads public post metadata with `parth-dl`, then downloads the exact image URLs captured during Inspect without cookies |
| TikTok photo posts and slideshows | `gallery-dl` | Detects and downloads photo items while ignoring slideshow audio/video |
| ZIP archives | Python standard library (`zipfile`) | Packages multiple downloaded images without another npm dependency |

Both extractor tools run as local command-line processes. They are not npm dependencies. Python 3.9 or newer is required for the image tools and ZIP creation. Platform behavior can change, so live availability is not guaranteed for every public URL.

## What Is Improved in v1.3.0

This release adds a separate audio-download path while keeping the existing video workflow:

- The flow remains paste link → inspect → choose a download action.
- YouTube and TikTok inspections show a **Download Audio** button below **Download** and **Download HD**.
- Audio is converted to MP3 at a fixed 192 kbps setting.
- Instagram keeps its existing video options; the audio button is not shown.
- The backend independently rejects audio requests for platforms other than YouTube and TikTok.
- FFprobe verifies the MP3 audio stream before the file is made available to the browser.
- Audio jobs use the existing queue, progress polling, cancellation, one-time file token, and cleanup flow.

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

1. Paste a supported public URL into Dovia.
2. Dovia inspects the link and determines whether it contains image or video media.
3. For video, choose **Download**, **Download HD**, or (for YouTube and TikTok) **Download Audio**.
4. For an image post, choose an individual image or **Download semua (ZIP)** for a carousel/slideshow.
5. Dovia validates the downloaded files and streams the selected file to the browser.

Dovia does not require a Dovia account or database. Instagram image downloading does not ask for Instagram credentials or browser cookies.

## Features

- **Automatic media detection** — Detects image posts and video posts after Inspect; no media-mode selector is needed before pasting a link.
- **Supported video platforms** — YouTube, TikTok, and Instagram public video URLs supported by the available extractors.
- **Supported audio platforms** — YouTube and TikTok only. Instagram audio is not offered.
- **Supported image platforms** — Public Instagram posts/carousels and TikTok photo posts/slideshows.
- **Image downloads** — Download each image separately or download all images in a multi-image post as one ZIP.
- **No Instagram cookies** — The Instagram image extractor uses public post metadata; private or login-gated posts remain unsupported.
- **Video inspection** — Retrieves video information and available formats before downloading.
- **Quality selection** — Choose between the available standard and HD options.
- **Audio download** — Downloads the best available audio source and converts it to MP3 at 192 kbps.
- **Download progress** — Displays job status, progress, speed, and estimated time.
- **Server-side queue** — Handles download jobs with configurable limits.
- **Browser delivery** — Streams validated MP4, MP3, image, or ZIP files to the browser as attachments.
- **Inspection timeout and cancellation** — Bounds network requests and stops inspections when the client disconnects.
- **Reliable progress polling** — Retries temporary network and server errors with an increasing delay; permanent client errors are not retried.
- **Collision-safe filenames** — Uses unique temporary paths and avoids overwriting an existing completed download.
- **Media validation** — Uses FFprobe to verify video/audio streams, checks image signatures, and validates ZIP creation.
- **Temporary file cleanup** — Removes image-job folders as soon as the ZIP or every individual image has been delivered; partial selections are cleared after 1 minute without download activity. Deletion retries transient Windows file locks, and leftover Dovia image folders from previous sessions are cleared at startup.
- **URL validation** — Rejects unsupported hosts, invalid media URLs, and local addresses.
- **Optional access key** — Adds access control when the application is used beyond the local machine.

Platform availability may change depending on source-platform restrictions, regional availability, privacy settings, rate limits, and extractor compatibility. Automated tests do not replace live checks against the external platforms.

## Requirements

- Node.js 22 or newer
- npm
- Python 3.9 or newer (for `parth-dl`, `gallery-dl`, and ZIP creation)
- `parth-dl`
- `gallery-dl`
- yt-dlp
- FFmpeg
- FFprobe

The complete FFmpeg package is required. FFmpeg and FFprobe must be available in the project directory or system `PATH`.

On Windows, `setup-ytdlp.bat` sets up or checks yt-dlp and FFmpeg/FFprobe. `setup-image-tools.bat` installs or updates `parth-dl` and `gallery-dl` through pip. After installation, make sure the Python `Scripts` folder is available in `PATH`, then open a new terminal.

## Installation

### 1. Clone the repository

```bash
git clone https://github.com/akumau12928-hue/Dovia.git
cd Dovia
```

### 2. Set up the media tools (Windows)

Run both scripts:

```bat
setup-ytdlp.bat
setup-image-tools.bat
```

Make sure `yt-dlp.exe`, `ffmpeg.exe`, and `ffprobe.exe` are available in the project directory or system `PATH`. Also check that these commands work in a new terminal:

```powershell
parth-dl --version
gallery-dl --version
py -3 --version
```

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
| `DOVIA_PARTH_DL_BIN` | `parth-dl` | Optional full path or command name for the Instagram extractor. |
| `DOVIA_GALLERY_DL_BIN` | `gallery-dl` | Optional full path or command name for the TikTok extractor. |
| `DOVIA_PYTHON` | `py -3` on Windows; `python3` elsewhere | Optional Python executable used to create ZIP archives. Set to an executable path, not a command with arguments. |

Do not expose the application to an untrusted network without appropriate access control and network protections.

## Temporary File Handling

Dovia stores temporary download artifacts in the server's `downloads/` directory. The directory is created automatically when needed and is excluded from Git.

- Each download uses a unique temporary path to avoid collisions.
- MP4/MP3 files are validated with FFprobe before they are marked as completed.
- Image files are checked against their file signatures and size limits before they are made available.
- Multi-image results are packaged into a ZIP using Python's standard library. Both individual image attachments and ZIP entries use the creator username as the filename prefix.
- Completed image collections remain available while the user is selecting individual images or requesting the ZIP. Dovia removes the job folder after a ZIP transfer or after every image has been delivered individually. If only some images are selected, it removes the folder after 1 minute without further download activity.
- Folder removal uses retry handling for transient Windows file locks; a failed removal stays tracked and is retried rather than being marked as cleaned prematurely.
- A completed file is streamed to the browser with the matching MIME type and attachment filename.
- Temporary media files and related yt-dlp artifacts are removed after transfer or when the job expires.
- At startup, Dovia removes orphaned image-job folders left by a previous server session. While the server runs, periodic cleanup removes recognized Dovia temporary artifacts older than 24 hours.
- Completed files and unrelated files are not removed by stale-file cleanup.

The browser and operating system handle the final download location on the user's device.

## Testing

Run the automated test suite with Node.js' built-in test runner:

```bash
npm test
```

The test suite covers:

- Short-link request timeouts and cancellation.
- Media verification timeouts and cancellation.
- Collision-safe download filenames and concurrent downloads.
- Instagram and TikTok image metadata parsing and image-signature validation.
- Image API inspection, download, MIME types, ZIP delivery, and incomplete extractor output.
- Cleanup of yt-dlp sidecar files and stale image-job directories.
- Polling retries for temporary errors and handling of permanent errors.
- Supported video/media URL validation and rejection of unsupported or local URLs.
- Audio option availability for YouTube/TikTok and rejection for Instagram.
- API inspection, queue handling, progress, MP4/MP3 file delivery, and client-disconnect cancellation.
- Queue-full behavior, queued and running job cancellation, failed-download recovery, and output validation.
- Windows setup validation for the minimum Node.js version.

Run JavaScript syntax checks with:

```bash
npm run check
```

Automated tests do not replace live testing against YouTube, TikTok, or Instagram. Live image extraction also depends on current platform behavior and the installed extractor versions.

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
│   ├── image-api.test.js
│   ├── image-downloader.test.js
│   ├── polling.test.js
│   ├── server.test.js
│   ├── setup.test.js
│   └── temp-cleanup.test.js
├── .env.example
├── .gitignore
├── aio.js
├── image-downloader.js
├── package.json
├── package-lock.json
├── README.md
├── server.js
├── setup-image-tools.bat
├── setup-ytdlp.bat
└── temp-cleanup.js
```

The following local files and folders are intentionally not included in release packages or Git: `.env`, `.git/`, `node_modules/`, `downloads/`, downloaded media, and locally installed media-tool executables.

## Notes

- Dovia is an independent personal project developed for learning and personal use.
- Some media may be unavailable because of platform restrictions, regional limitations, privacy settings, rate limits, or login requirements.
- Instagram image downloading does not use browser cookies. Private or login-gated posts are unsupported.
- Clipboard access may require HTTPS or localhost. Manual paste remains available when browser permissions are restricted.
- Never commit `.env`, access keys, personal cookies, downloaded media, or other sensitive files to GitHub.

## Disclaimer

Dovia is an independent project and is not affiliated with YouTube, TikTok, or Instagram.

Users are responsible for ensuring that their downloads comply with applicable copyright laws and the terms of service of the platforms involved.
