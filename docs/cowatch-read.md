# Independent reading of co-watch uploads

`latest_cowatch` reads the latest **user-uploaded** co-watch clip for a device. It performs GET requests only, sends no phone commands, and never substitutes a live screenshot when an upload is missing. The phone can be offline after a successful upload.

## Existing upload and storage

- Android 0.3.9.14 posts a ZIP to authenticated `POST /api/cowatch/upload`.
- The packet contains `manifest.json`, `timeline.jpg` (up to six representative frames in one JPEG), and optional `audio.wav` (16 kHz mono PCM16). It does **not** contain an MP4 or full video, and the individual frames are not stored as separate image files.
- The backend uses `${LINJIAN_DATA_DIR}/cowatch/<job_id>/`; without that variable, the data root is `server/data` beside `linjian_server.py`. There is no database or object-storage layer.
- `result.json` stores the upload time in milliseconds, job/read/session/device IDs, selected window, frame timestamps, audio start/end/duration, ASR status, transcript and segments. The new implementation also retains the input manifest for metadata.
- Non-silent audio is retained only while queued/processing. The existing ASR worker downloads it and submits its transcript; completion deletes the backend audio. The worker also deletes its temporary audio.
- Existing retention remains at most 12 records, with records older than 24 hours removed during upload/claim. A free Render service's ephemeral filesystem is not persistent across redeploys. This fix does not change hosting or storage architecture.

## Independent read paths

| Entry | Purpose |
| --- | --- |
| `GET /api/cowatch/latest?device_id=...` | Metadata, transcript and immutable image reference for the latest upload |
| `GET /api/cowatch/image?job_id=...&device_id=...` | JPEG for that specific record; never resolves through latest screenshot |
| `GET /api/cowatch/result?job_id=...` | Existing Android result polling; retained unchanged |
| MCP `latest_cowatch` | Returns latest metadata and embeds the matching JPEG as an image content block |
| MCP `latest_screen` | Reads the most recent live/manual screenshot |
| MCP `peek_screen` | Requests a **new** screenshot from the phone |

All HTTP co-watch paths retain the existing token authentication. The MCP entry is annotated read-only and bypasses the legacy activity-writing tool wrapper. It requests the image by the metadata's job ID, so a concurrent new upload cannot mix two records.

New uploads no longer copy a JPEG into `data/screenshots/peek_<timestamp>.jpg`. For records that predate this fix and still exist on disk, `latest_screen` excludes their legacy screenshot copies. The authoritative upload remains in its job directory.

## Metadata limitations

`window_seconds` is the selected buffer window, not necessarily the amount actually recorded. `duration_ms` uses PCM sample duration when audio was captured, otherwise the span between representative frame timestamps; `duration_basis` identifies which measurement is used.

Android 0.3.9.14 does not send the selected source application's name/package. Those records return `source_app.status = not_reported_by_client` and null name/package. Do not invent the source from the phone's current application. The backend retains an explicitly supplied `source_app` object (`app_name`, `package_name`) when a future client sends it.

`audio` reports whether samples were received, whether the raw WAV remains, transcription status and the reading method. Chat reads `transcript` and `segments` from the same result; raw audio is worker-only and normally already deleted. Segment boundaries describe audio chunks, not word-aligned timestamps.

## Verification

From `server/`: `python3 -m unittest test_cowatch -v`.

From `mcp/`: install the existing dependencies, then `node --test test/cowatch.test.js`.

The MCP test uses the real Python backend and Node MCP server with a simulated phone. It uploads a co-watch packet, reads `latest_cowatch`, calls `peek_screen`, supplies a new screenshot as the phone would, and checks that the second `latest_cowatch` has identical metadata and image bytes while `latest_screen` returns the new screenshot. It also checks that read-only co-watch retrieval creates no phone command or activity event.

After deployment, refresh the connected plugin's tool list so existing Chat conversations can discover `latest_cowatch` and the revised screenshot descriptions. Verify once with a real user upload before claiming phone acceptance.
