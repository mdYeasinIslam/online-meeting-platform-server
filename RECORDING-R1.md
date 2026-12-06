# Phase R1.2 recording update

The recording failure was traced to LiveKit's terminal Egress response shape. The two reported jobs completed with no provider error and returned their requested MP4 path, size and duration in the legacy singleton `result.file`; `fileResults` was empty. The adapter read only `fileResults[0]`, discarded the valid result and later rejected the zero-byte placeholder. The adapter now reads both SDK response forms, and completed jobs stay in `processing` until the exact key, size and `video/mp4` metadata are confirmed by Backblaze `HeadObject`. Missing or mismatched data cannot be marked complete. Existing B2 object checks timed out, so the old files were not recovered or independently verified.

The previous per-recording participant approval panel is removed. Before admission/join, the meeting UI presents a recording notice explaining private audio/video capture, the active indicator and the ability to leave. The notice acknowledgment is stored with the meeting host or admission record; it is not described as legal consent. Host start remains direct, while recording is blocked unless the connected host and admitted participants have acknowledged the notice. New admissions during a recording are not canceled by a consent-list check; their notice acknowledgment is checked before credentials are issued.

The in-meeting recording area is a compact status row with host-only Start/Stop controls, active indicator, elapsed time and a minimal finalization state. Errors and saved notifications use the existing toast system. The dashboard contains the host's private recording library, with title/date/duration/status, explicit watch and download actions, a video player, and confirmed deletion. Signed URLs last five minutes and are fetched only on explicit action. Deletion removes each exact-key B2 version and delete marker; daily operation reservations account for each list and delete request.

Host moderation uses authenticated backend routes and LiveKit RoomService operations. Microphone and camera tracks are muted server-side; the target receives a targeted instruction so its local device state and camera-dependent sign-recognition lifecycle are updated. Removal revokes all target admissions, revokes prior LiveKit tokens and removes the participant. The participant grid and Participants sidebar call the same moderation action handler. Message and Sign Message remain available in the existing sidebar.

## Private configuration

Backend-only values belong in `online-meeting-platform-server/.env`. Keep the B2 application key ID and key there; never put them in frontend `.env.local`, source code or chat. The existing backend configuration requires:

```dotenv
RECORDING_ENABLED=true
RECORDING_LIVEKIT_PLAN=build
RECORDING_B2_PRIVATE_BUCKET_VERIFIED=true
RECORDING_B2_ZERO_DOLLAR_CAPS_VERIFIED=true
RECORDING_QUOTA_VERIFIED_AT=<current ISO-8601 UTC verification time>
RECORDING_LIVEKIT_REMAINING_SECONDS=<verified remaining monthly seconds>
RECORDING_B2_REMAINING_BYTES=<verified remaining storage bytes>
RECORDING_B2_REMAINING_DOWNLOAD_BYTES=<verified remaining daily download bytes>
RECORDING_B2_REMAINING_CLASS_B=<verified remaining Class B operations>
RECORDING_B2_REMAINING_CLASS_C=<verified remaining Class C operations>
RECORDING_MAX_ATTEMPTS=5
B2_BUCKET=video-conference
B2_REGION=us-east-005
B2_ENDPOINT=https://s3.us-east-005.backblazeb2.com
B2_APPLICATION_KEY_ID=<private B2 application key ID>
B2_APPLICATION_KEY=<private B2 application key>
```

The previously confirmed LiveKit usage was zero seconds across the user's only Build project, against the stated 3,600-second monthly allowance. The app still fails closed if its quota timestamp is older than 24 hours, its reserved attempt budget is exhausted, or storage/download/Class B/Class C allowance is unavailable. Keep the $0 B2 spending caps and usage alerts enabled. No billing, payment method, AI service or new runtime dependency was added for R1.2.

The existing 300-second watchdog and attempt/byte reservations remain in force. A backend crash or provider/network outage can delay watchdog action, so keep the backend running during a manual test. No real Egress recording or production camera/microphone moderation was initiated by this work.

## Manual two-minute check

1. Privately confirm the B2 application key remains valid and the quota timestamp is current (you can inspect timestamps without sharing key values). Check that the 3,600-second monthly LiveKit allowance and current B2 remaining budgets still cover the reserved attempt. Do not refresh a timestamp without checking the dashboards.
2. Start the backend and frontend normally. Sign in as host, create a meeting, and join. Read and acknowledge the recording notice before entering; have the second participant do the same. Confirm normal media, chat and sign recognition still work.
3. Select **Start Recording** once. Confirm the compact red indicator appears for everyone. Record for about two minutes and select **Stop Recording**.
4. Wait for **Finalizing recording…** to resolve and the toast confirming it was saved. If it fails, stop and inspect LiveKit Egress state and B2 object metadata before using another attempt.
5. Leave or end the meeting, open **Dashboard → Recordings**, then watch and seek through the MP4, download it, and verify the media. Use Delete only after confirming; deletion removes stored versions and metadata is retained as a hidden tombstone for safe retry/audit.

No credentials were printed or changed. The earlier investigation used read-only LiveKit Egress inspection and attempted B2 `HEAD` checks, which timed out. No new provider calls, recording, commit, push or deployment were performed during implementation.
