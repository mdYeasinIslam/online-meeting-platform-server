# Admin and user dashboards

## Module boundary and extraction dependencies

The Admin UI is under `online-meeting-platform/src/@modules/dashboard/admin` and
`online-meeting-platform/src/app/admin`. Its only cross-module UI dependency is
the shared dashboard shell and API base URL. It does not import User Dashboard,
meeting-room UI, chat, caption, or sign-recognition components.

The Admin API is in `src/app/modules/admin`; its shared dependencies are:

* Express app/configuration, error handling, CSRF and Mongo-backed sessions.
* `User` for credentials, role, status and admin allowlist checks.
* `Meeting` and the existing meeting termination service.
* `MeetingAttendance` for attendance views.
* `RecordingCopy` and `RecordingServiceCopy` for metadata and private B2 deletion.
* LiveKit server SDK (only through the existing webhook and termination service).

To extract Admin into another project, carry the Admin UI/API folders, admin
session middleware/types, Admin audit and operation-lock models, admin-related
environment parsing, bootstrap migration, and the listed shared service
interfaces. Provide adapters for user lookup/password verification, meeting
termination, attendance query, and private recording deletion. Preserve the
admin cookie scope, CSRF origin checks, DB role plus allowlist check, and audit
write semantics. Do not copy the User Dashboard or private meeting UI.

## Configuration and startup

Set `ADMIN_EMAILS` to a comma-separated list of normalized email addresses.
For initial provisioning, set both `ADMIN_BOOTSTRAP_EMAIL` and
`ADMIN_BOOTSTRAP_PASSWORD`; the email must appear in `ADMIN_EMAILS` and password
length is 12–128 characters. `ADMIN_SESSION_SECRET` must be at least 32
characters in production. It signs a separate eight-hour admin session and is
never sent to the browser. No credential is logged or returned by the API.

Startup order is: parse/validate environment; connect to MongoDB; initialize
existing and new indexes; backfill missing `role=user` and `status=active` on
older User records; provision or verify the configured bootstrap user; open
separate user/admin session stores; then start listening. A missing bootstrap
user is created with the existing scrypt password hash. An existing non-admin
user is promoted only if the configured password matches its existing password
or it has a verified Google identity; in the Google case, the configured
bootstrap password is added using the existing password hash mechanism. A
different existing password causes startup failure without changing the record.
An existing active admin is left
unchanged, including its password. A disabled bootstrap admin causes startup to
fail for operator review. Re-running startup is idempotent.

## Authentication/API behavior

Normal `/api/auth/*` login, registration and Google OAuth continue to use the
existing user session and cookie. `/dashboard` uses that session. Admin uses
`/api/admin/auth/login` (and a distinct optional Google flow at
`/api/admin/auth/google`) with cookie `lets-talk.admin.sid`, its own Mongo
collection and `ADMIN_SESSION_SECRET`. Every Admin request rechecks active DB
role and configured email allowlist. A normal login does not create an Admin
session. Admin mutations use the admin session-bound CSRF token from
`GET /api/admin/auth/csrf`.

Admin endpoints: `GET /auth/me`, `POST /auth/logout`, `GET /overview`,
`GET /users`, `GET /users/:userId`, `POST /users/:userId/status`,
`POST /users/:userId/role`, `GET /meetings`, `GET /meetings/:roomId`,
`POST /meetings/:roomId/terminate`, `GET /participants`, `GET /recordings`,
`POST /recordings/:id/delete`, `GET /activity`, and `GET /settings`.
List endpoints accept `page` (20 entries per page); user listing also accepts
`search`, `role`, and `status`; meeting listing accepts `status`.

User dashboard endpoints are authenticated by the existing normal session:
`GET /api/dashboard/overview`, `/meetings?page=1&type=hosted|attended`, and
`/participants?page=1`. Existing owned recording actions remain under
`/api/recordings`; access continues to return short-lived private B2 URLs only
to the recording owner.

## Attendance

Attendance interval materialization requires MongoDB transactions, so the
deployment database must be a replica set or sharded cluster with transaction
support. A standalone MongoDB server is unsupported: processing fails and the
webhook can be retried; there is deliberately no non-atomic fallback. The
interval replacement, event acknowledgement, and lock fencing check commit in
one transaction. Identity locks have a monotonically increasing fence value;
a worker superseded after lease expiry cannot commit its older snapshot.

Only signature-validated LiveKit `participant_joined`, `participant_left`, and
`room_finished` webhooks create attendance. Admission approval alone never does.
The event inbox has a unique LiveKit event ID and is replay-safe. Per-meeting,
per-identity Mongo lock serializes rebuilds; intervals are rebuilt in provider
event-time order, so out-of-order delivery converges. Reconnects produce a new
interval. Authenticated identities map through the stored accepted admission
(or host user); guest identities map through the accepted guest admission and
retain only their display name and opaque identity. A leave without a prior join
is ignored. A later join after an unmatched join marks the older interval
incomplete and leaves its end/duration unknown. `room_finished` closes intervals
at provider time, including when it arrives before older participant events.
If no leave nor room-finished event is ever delivered, the last interval remains
open/unknown; the system does not invent an attendance end time. Event inbox
records allow retries and later reconciliation.

## Audit events and retention

`AdminAuditEvent` records timestamp, action, actor user ID (or `system:bootstrap`),
target type/opaque ID, optional operation ID, minimal before/after values,
outcome, and stable error code. Events include `admin.user_status_changed`,
`admin.admin_access_granted`, `admin.admin_access_revoked`,
`admin.recording_delete_requested|deleted|delete_failed`,
`admin.meeting_termination_requested|terminated|termination_partial|termination_failed`,
`admin.authenticated`, `admin.signed_out`, and bootstrap create/promotion.
It intentionally excludes chat, captions, sign labels, password values, OAuth
tokens, and request bodies. Admin status/role changes serialize through a
database lock and protect the last active allowlisted admin.

Meeting termination audit outcomes keep recording stop and room termination
separate. A recording stop failure followed by successful room termination is
`partially_succeeded`; failed room termination remains `failed` and leaves the
meeting in its retryable `ending` state. Each requested operation has one
terminal result event linked by its operation ID. No provider error bodies,
credentials, or recording URLs are stored.

## Migration, compatibility, rollback

There is no destructive migration. Startup backfills missing User role/status
values and creates the new attendance, audit and lock indexes. New attendance
collections start empty; historical admission records are not converted into
attendance because they do not prove a participant connected. Existing
`/dashboard`, auth/Google OAuth, meeting create/join, host admission/moderation,
LiveKit audio/video, conversation/sign recognition, and private B2 recording
flows remain on their current services. The existing dashboard component stays
at `/dashboard`; new pages are additive.

Rollback can revert application code while leaving added fields and collections
in place. Older code ignores the additive User fields and new collections. Do
not remove admin role/status fields while any version still reads them. To
disable Admin access immediately, empty `ADMIN_EMAILS`, stop the service, or
remove the Admin routes in a rollback release; existing admin sessions are
rejected on the next request because the allowlist is checked every time.

Validation commands: `npm run typecheck`, `npm test` in the server folder, and
`npm run typecheck` plus `npm run build` in the frontend folder.

## Dashboard pagination and historical attendance

All five Admin lists, User meetings/participants, and the private owner recording
list accept `page` (positive integer, default 1). Responses include `page`,
`pageSize: 20`, `total`, and `hasMore`. Existing collection keys remain `items`,
`meetings`, or `recordings`. Recording list pagination is additive: requests
without `page` still return the first 20 owned recordings. Recording lifecycle,
access/download, and deletion endpoints are unchanged.

Supported Admin filters are `search`, `role=user|admin`, and
`status=active|disabled` on users; `status=active|ending|ended` on meetings;
and exact `meetingId` on participants. Recording/activity APIs do not expose
filters. User meetings support `type=hosted|attended` (default hosted); attended
excludes hosted meetings and requires an actual stored connection interval.
User participants include other participants from meetings the session user
hosted or attended. IDs supplied by the client do not determine authorization.
Membership lookups and result pagination run in MongoDB without the former
500-interval cap. Reconnects remain separate participant intervals but do not
duplicate meetings in history. The overview uses the same complete membership
scope instead of sampling the latest 20 attendance records.

Lists sort descending by `createdAt` (or `joinedAt` for attendance), then `_id`
as a unique tie-breaker. Totals count matching records. User history uses a
single aggregation facet for page rows and totals. Numbered pages are live
views, not a snapshot held between HTTP requests: concurrent inserts/deletes
can shift offsets, and refreshing reflects the current data.

Meeting list DTOs now include:

```json
{
  "participantCount": null,
  "attendance": {
    "state": "unavailable",
    "coverage": "unknown",
    "intervalCount": null
  }
}
```

`participantCount` remains an interval count for compatibility, but becomes
nullable when attendance is unavailable; it never meant unique people.
`attendance.state` is `available` for observed intervals, `unavailable` when no
records exist and coverage is unknown, and `confirmed_zero` only with explicit
complete-coverage evidence. Inspection found no trustworthy tracking start
timestamp or complete-coverage marker in the current models/configuration.
Consequently **current endpoints never emit `confirmed_zero`**. The classifier
and UI support and test that state, but its complete-coverage branch is reserved
for a future verified source. Neither an earliest event, a deployment date,
`room_finished`, nor admission approval proves complete coverage. No timestamp
or attendance is backfilled. Positive observed counts also carry
`coverage: "unknown"`; they do not claim an exhaustive historical total.
User overview exposes `attendanceCoverage: "unknown"`; its observed participant
count is null when there are no records. Missing durations remain null.

The UI retains applied filters on page changes, resets page on filter changes,
and applies text searches on form submission. It hides previous-page results
while loading; aborted/stale responses cannot replace the current page. Error
states offer Retry and paging back remains available. Totals are shown only
from API metadata. No schema migration or new environment variable is needed.
