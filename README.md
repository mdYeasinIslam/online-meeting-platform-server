# Lets-Talk — server

This existing Express application owns authentication, MongoDB profiles/sessions/meetings, authorization, Google OAuth callbacks and LiveKit room/token operations. Next.js is the separate UI client. Supabase, PeerJS and Socket.io are not used.

## Start locally

Use Node.js 22.16 or later. In this folder:

```bash
npm ci
npm run dev
```

Before starting, add the required settings to your existing `.env`. Do not replace your existing file with the example. Real env files were not modified during implementation.

| Variable | Required / default |
| --- | --- |
| `MONGODB_URI` | Required; connection URI including the application database |
| `SESSION_SECRET` | Required; random secret of at least 32 characters |
| `ADMIN_SESSION_SECRET` | Required in production; separate random secret, at least 32 characters |
| `ADMIN_EMAILS` | Comma-separated server-side admin allowlist |
| `ADMIN_BOOTSTRAP_EMAIL` | Optional initial account; must be in `ADMIN_EMAILS` |
| `ADMIN_BOOTSTRAP_PASSWORD` | Required together with bootstrap email; 12–128 characters |
| `PORT` | Defaults to `5000` |
| `NODE_ENV` | `development` locally; `production` on HTTPS deployments |
| `FRONTEND_URL` | Exact client origin; defaults to `http://localhost:3000`; required in production |
| `API_PUBLIC_URL` | Public API origin; defaults to `http://localhost:5000`; required in production |
| `COOKIE_SAME_SITE` | Defaults to `lax`; use `none` only for cross-site HTTPS deployments |
| `TRUST_PROXY_HOPS` | Defaults to `0`; set only for your known proxy topology |
| `GOOGLE_CLIENT_ID` | Optional; required with the secret to enable Google login |
| `GOOGLE_CLIENT_SECRET` | Optional Google secret; server-only |
| `LIVEKIT_URL` | Optional until requesting join tokens; normally `wss://<project>.livekit.cloud` |
| `LIVEKIT_API_KEY` | Server-only LiveKit key |
| `LIVEKIT_API_SECRET` | Server-only LiveKit secret |

Generate a session secret locally:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The existing MongoDB URI passed a read-only connection/ping during implementation. No existing records were changed. `SESSION_SECRET`, Google and LiveKit settings were absent from the inspected real `.env`; supply them yourself. Startup deliberately fails clearly when required configuration or MongoDB/index initialization fails.

### MongoDB

Create an application database/user, permit your development/deployment IP in Atlas, and put the correct URI in `MONGODB_URI`. Percent-encode reserved characters in the password. Startup creates/validates the User/Meeting indexes. Profiles, password hashes, meetings and sessions stay on this server's database.

Passwords use salted asynchronous scrypt (`N=32768`, `r=8`, `p=1`). Password hashes and OAuth IDs are excluded from default model selection and never returned in API DTOs. Credentials registration starts an authenticated session. Sessions are MongoDB-backed, expire after seven days, regenerate on login and are destroyed on logout.

### Cookies, CORS and CSRF

The frontend sends `credentials: include`. Only the exact `FRONTEND_URL` origin is allowed. Before a mutation the client calls `GET /api/auth/csrf`, then sends the returned value as `X-CSRF-Token`. All POST requests require both the matching Origin and a session-bound token, including register/login/logout.

Cookies are HttpOnly and Secure in production. Prefer same-site frontend/API domains so `SameSite=Lax` works reliably. Distinct hosting sites may require `SameSite=None; Secure` and can still be affected by browser third-party-cookie restrictions; a same-site custom domain or reverse proxy avoids that issue. Google OAuth returns from another site, so use Lax rather than Strict for that flow. Set trusted proxy hops accurately when TLS terminates before Express.

Auth endpoint rate limits are local to this single Express process, appropriate for the Day-1 single-instance deployment. A multi-instance deployment would need a shared rate-limit store.

### Google OAuth

Create a Google OAuth Web Application client and set its authorized redirect URI to exactly:

```text
http://localhost:5000/api/auth/google/callback
```

In production use `${API_PUBLIC_URL}/api/auth/google/callback`. Configure your consent screen/test users and put the client ID/secret only in server `.env`. The server validates OAuth state, requires a verified Google email and preserves a validated meeting destination. Existing password accounts are not silently linked to a Google identity with the same email; use password login for those accounts. Manual account linking is outside Day 1.

With either Google setting absent, Google login is disabled and email/password login still works. The providers endpoint tells the UI whether to display the Google button.

### LiveKit

Create a LiveKit Cloud project or configure a server, then add its URL/key/secret. The token endpoint requires an active persisted meeting and authenticated session, derives identity/name from that user, and provisions/reuses the LiveKit room with the persisted meeting capacity (currently default 20). If the service reports a different capacity it refuses to issue a token. The limit is also embedded in join-token room configuration. Before issuing a token, Express queries LiveKit participants and returns 409 when the configured capacity is already occupied by other identities. Existing identities can reconnect. During Day-2 tests the configured LiveKit service admitted an eighth participant despite reporting the configured limit; the additional Express check handles full rooms, but simultaneous admissions still depend on LiveKit enforcing its configured limit.

Current join tokens expire after 60 seconds and allow joining only the requested room, publishing media/data and subscribing; they do not grant room administration, creation or recording. Missing credentials or provisioning failures return 503. The API secret is never returned. Day-2 browser tests exercise actual LiveKit media, seven participants, and the Express full-room response using temporary rooms and an isolated MongoDB database.

## Endpoints

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/health` | Process liveness |
| GET | `/api/auth/csrf` | Session-bound CSRF token |
| GET | `/api/auth/providers` | Google availability |
| POST | `/api/auth/register` | Display name/email/password registration |
| POST | `/api/auth/login` | Email/password login |
| POST | `/api/auth/logout` | Destroy session and clear cookie |
| GET | `/api/auth/me` | Current authenticated user |
| GET | `/api/auth/google?next=…` | Start Google authentication |
| GET | `/api/auth/google/callback` | OAuth callback |
| POST | `/api/meetings` | Create meeting; host from session, optional title |
| GET | `/api/meetings?page=1` | Hosted meetings, 20 per page |
| GET | `/api/meetings/:roomId` | Authenticated meeting lookup |
| POST | `/api/meetings/:roomId/token` | Room-scoped LiveKit credentials; empty JSON body |

The active copied API exposes public invite metadata and host-approved authenticated/guest admission. Only approved participants (and the host) can obtain credentials or access conversation history. First-time participants use the existing waiting room. Validation failures use 400, missing authentication 401, origin/CSRF rejection 403, unknown meetings 404, duplicates 409, ended meetings 410, rate limits 429, and service/database failures 503. Error responses do not expose database/secret details.

Meeting has roomId (unique UUID), hostUserId, title, createdAt/updatedAt, endedAt, status and maxParticipants. Host meeting termination uses the persisted lifecycle lease.

## Build and test

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm start
```

Tests use a disposable MongoDB and real Express sessions/model operations. LiveKit room provisioning is mocked while its JWT is generated and cryptographically verified. Google consent redirect/state rejection are tested without contacting Google; successful Google authentication requires real credentials and manual verification.

`npm run test:serve` is only the isolated browser-test fixture used by the client Playwright suite. By default it ignores real `.env`; `DAY2_LIVEKIT=1` opts into only its LiveKit settings for real media tests. The fixture must not be deployed.

## Repository hygiene

The existing repository already tracks `.env` and some `node_modules` files. Their tracking was not altered and no secrets were committed. New `.gitignore` rules prevent new ignored paths but do not untrack existing files. Package installation updates tracked dependency artifacts; these are generated, not application source edits. Review existing tracked secrets/vendor files before publishing; no Git history or staging state was rewritten here.

See [server delivery details](docs/DAY-1-DELIVERY.md) and the [client delivery report](../online-meeting-platform/docs/DAY-1-DELIVERY.md).

Admin and User dashboard isolation, bootstrap behavior, endpoint contracts,
attendance processing, audit fields, migration and rollback are documented in
[ADMIN-DASHBOARDS.md](docs/ADMIN-DASHBOARDS.md).

Reference: [Express sessions](https://expressjs.com/en/resources/middleware/session/), [Passport OAuth state](https://www.passportjs.org/tutorials/google/state/), [LiveKit server SDK](https://docs.livekit.io/reference/server-sdk-js/).

## Render deployment

The configured build compiles `src/updated/serverCopy.ts` into `dist/updated/serverCopy.js` (`rootDir: ./src`, `outDir: dist`). Keep this output path aligned with `npm start` and `package.json` main. A rootDir of `./` instead emits `dist/src/updated/serverCopy.js` and causes a missing entrypoint on a clean deployment.

For the separate `online-meeting-platform-server` GitHub repository:

- Runtime: Node.
- Root Directory: leave blank (package.json is already at repository root).
- Branch: the branch containing the latest server changes.
- Build Command: `npm ci --include=dev && npm run build`.
- Start Command: `npm start`.
- Health Check Path: `/health`.

If deploying from a combined repository instead, set Root Directory to `online-meeting-platform-server`. Build/start commands are relative to that directory. Do not use `src` as the Render Root Directory.

Set server variables in Render's Environment settings; do not commit `.env`. Use production HTTPS frontend/API origins, a WSS LiveKit URL, and the appropriate secure-cookie/proxy settings from the table above. TypeScript is a development dependency, so the build command explicitly installs development dependencies even with `NODE_ENV=production`. Render supplies PORT. After pushing the fix to the configured deployment branch, redeploy; the deployed build must include the corrected tsconfig.json. A local build proves the output layout, not successful deployment to your Render account.

References: [Render Node deployment](https://render.com/docs/deploy-node-express-app), [Render service root/build/start settings](https://render.com/docs/your-first-deploy).


## Phase 6.2 admission and active-meeting conversation

`npm run dev` still starts `src/updated/serverCopy.ts`. Configure the existing `.env`
with local MongoDB, session, frontend origin and LiveKit settings; no new backend
services or environment variables are required. The frontend now uses normal
`npm run dev` for localhost-only automatic six-phrase recognition. No model templates,
webcam frames, raw landmarks or probability vectors are stored by conversation APIs.

Active routes added under `/api/meetings/:roomId`:

* `GET /join-requests/current`: restore the session user's or server-session guest's
  accepted admission; never accepts a display name/client identity as authorization.
* `GET /conversation?limit=100`: most recent page, chronologically ordered.
  `before=<sequence>` loads earlier events; `after=<sequence>` loads missed new events.
  Each page has at most 100 entries and a `hasMore` flag.
* `POST /conversation`: strict `{id:<UUID v4>,kind:"message"|"sign",text}` only.
  Authenticated sender/name, meeting association, event sequence and timestamp come
  from the server. Retries of the same sender/event ID return the immutable stored
  event; changing content under the same ID returns 409.
* `POST /admissions/:requestId/revoke`: host-only CSRF-protected explicit revocation.
  It revokes database admission before requesting removal from LiveKit if present.
  Retrying the same revocation is safe. No extra host UI was introduced.

Accepted admission lasts for the active meeting; the existing 30-minute timeout now
applies only to pending requests. Voluntary leave and disconnect never revoke it.
Authenticated identity comes from the existing user session. Guest admission can be
recovered from the signed HttpOnly session backed by MongoDB; only request references
(up to 64 meetings) are kept in session metadata. Existing `X-Join-Secret` proof remains
compatible and is checked against a stored SHA256 hash. `X-Meeting-Request` alone is
never sufficient. Admission in another meeting, rejected/revoked status or an ended
meeting cannot authorize conversation reads/writes or fresh room tokens. A guest who
loses both session and proof must request admission again. Login/session regeneration
keeps its existing authentication behavior.

New collection: `meetingconversationevents` (Mongoose `MeetingConversationEvent`).
Fields: meetingId, eventId, sequence, kind, participantId, participantName, text,
createdAt, updatedAt, expiresAt. Indexes: unique `(meetingId,participantId,eventId)`,
unique `(meetingId,sequence)`, and TTL `expiresAt` with expireAfterSeconds 0.
`Meeting.conversationSequence` is an optional/default-zero counter, incremented under
the existing cross-process meeting operation lease. It gives stable incremental
pagination across API processes; ObjectId ordering alone is not the event cursor.
No existing records are rewritten or destructive migration run. Normal startup
initializes the new collection/indexes and therefore needs the usual MongoDB index
permissions.

Retention policy: history lives for the active meeting, not as a permanent archive.
On successful host termination, accepted admissions become revoked and conversation
rows receive `expiresAt=now`. MongoDB TTL deletion is asynchronous (usually checked
periodically); active APIs deny access immediately once ending/ended. If the API
process crashes between marking ended and scheduling cleanup, rows remain inaccessible;
an idempotent retry of the host end endpoint schedules TTL cleanup. Meetings left
active indefinitely retain their history until explicitly ended; no automatic idle
termination was added. Other existing database records are not deleted.

MongoDB is the source of truth. The client saves once before its existing reliable
LiveKit notification and merges server-confirmed history with namespaced IDs. Missed
notifications recover via incremental polling/reconnect sync; failed saves are shown
and retried with the same ID. No second broadcast service was added.

Revocation cannot guarantee recall of an already issued/in-flight bearer token beyond
LiveKit's removal behavior and its existing 60-second join-token lifetime. Database
access and fresh token issuance are denied immediately. No stronger provider-side
revocation guarantee is claimed.

Focused isolated verification:
`node --import tsx --test tests/updated/*.testCopy.ts`; then `npm run typecheck`,
`npm run lint`, `npm run build`. These tests create disposable MongoMemoryServer
instances, never use the configured live MongoDB. The two legacy full-suite files
currently import the removed `createApp` export from `src/App.ts`; see the Phase 6.2
report for the unchanged baseline failure rather than changing authentication for it.

Rollback is source-only: restore the Phase 6.2 touched files from your saved review
baseline and restart. Keep existing records; the additive counter, new collection,
indexes and optional session metadata are inert with the previous client/server.
There is no reverse migration and no need to delete data to roll back.
