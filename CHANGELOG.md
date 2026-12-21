# Changelog

All notable Dovia changes are documented here.

## [1.4.0] — 2026-12-21

### Added
- Automatic image detection after Inspect for supported public Instagram and TikTok posts.
- Instagram image-post and carousel support, including anonymous extraction without Instagram login or browser cookies.
- TikTok photo-post and slideshow support.
- Individual image downloads and a ZIP download for multi-image posts.
- Creator-based filenames: individual images use `username_01.jpg`, `username_02.jpg`, and so on; the ZIP archive uses `username.zip`.
- Direct Instagram image downloads from the exact CDN URLs captured during Inspect, avoiding a second carousel extraction during download.
- Image validation, bounded download concurrency, request/process timeouts, URL allowlisting, and output-size limits.
- ZIP creation with Python's standard-library `zipfile`, using safe staged filenames to avoid Windows path and malformed-Unicode issues.
- Image-job cleanup after ZIP delivery or after every individual image has been delivered; partially downloaded collections are cleaned after one minute without further download activity. Cleanup retries transient Windows file locks, and orphaned image folders from previous sessions are removed at startup.

### Preserved
- Existing video download workflow and automatic media detection; no initial video/audio/image mode selector.
- YouTube and TikTok audio downloads as MP3 at 192 kbps. Instagram does not offer the audio action.
- Existing queue, progress polling, cancellation, access-key compatibility, and video/audio validation behavior.

### Requirements and limitations
- Node.js 22 or newer.
- Python 3.9 or newer, `parth-dl`, and `gallery-dl` for image extraction and ZIP creation.
- yt-dlp, FFmpeg, and FFprobe for the existing video/audio workflow.
- Only public, anonymously accessible image posts are supported. Private or login-restricted Instagram posts are not supported. Instagram carousels containing video items are not treated as image-only carousels.
- Availability depends on the source platforms and their current restrictions; extractor compatibility may change over time.

## [1.3.0]

### Added
- Audio downloads for YouTube and TikTok.
- MP3 output at a fixed 192 kbps setting.
- Backend platform validation and FFprobe verification of the resulting audio stream.

## [1.2.0]

### Improved
- Simplified the interface and improved responsive layout, focus visibility, and reduced-motion handling.
- Kept the existing video inspection and download workflow.

## [1.1.0]

### Improved
- Inspection timeouts and cancellation, unique temporary paths, cleanup, polling retries, and failed-download recovery.
- Automated coverage for queue cancellation, output validation, and Windows Node.js version checks.

## [1.0.0]

- Initial Dovia release.
