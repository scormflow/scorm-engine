# ScormFlow — Server

> **Open-source infrastructure for SCORM, xAPI, and cmi5 — with built-in LRS, webhooks, and AI analytics.**
> Headless, API-first runtime engine. Embed it in a Node app, run it as a Docker container, or pair it with [`@scormflow/react`](https://github.com/scormflow/scorm-engine-client). Vendor-neutral REST API, end-to-end typed.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.json)

---

## Why ScormFlow

Existing open-source SCORM projects are either runtime libraries (no persistence) or full LMS forks (everything you don't want). ScormFlow is the missing middle: a small, embeddable engine that handles parsing, runtime APIs, tracking, and analytics — and stops there. You compose the LMS on top.

- **Pluggable everywhere** — storage (local / S3 / R2 / MinIO), auth (API key / JWT), database (Postgres / SQLite), AI provider (BYO key).
- **Standards-first** — SCORM 1.2, SCORM 2004, xAPI, and cmi5 share one normalized event model.
- **Headless** — every UI feature in the ecosystem is built on the public REST API. No private endpoints.
- **Zero third-party SCORM libraries** — clean-room implementation of the SCORM JS APIs. Any spec-compliant course works.

---

## Quick Start

### Docker

```bash
git clone https://github.com/scormflow/scorm-engine.git
cd scorm-engine
cp .env.example .env
docker compose -f docker/docker-compose.yml up
```

The engine is now live on `http://localhost:3000`. Liveness: `GET /healthz`. Readiness (database + storage reachable, `503` otherwise): `GET /readyz`. Both are also served inside the API as `/api/v1/health` and `/api/v1/ready`.

### Embed in a Node app

```bash
npm install @scormflow/server
```

```ts
import { buildApp, loadEnv } from '@scormflow/server';

const env = loadEnv();
const app = await buildApp({ env });
await app.listen({ port: 3000 });
```

---

## REST API (excerpt)

Full spec: [`openapi/openapi.yaml`](openapi/openapi.yaml).

```
POST   /api/v1/courses                        Upload + register a SCORM package
POST   /api/v1/courses/validate               Validate a package without registering (full report)
GET    /api/v1/courses                        List courses for the tenant
GET    /api/v1/courses/:id                    Course metadata + SCO tree
GET    /api/v1/courses/:id/content/*          Stream an extracted package file (attempt tokens get their pinned release)
GET    /api/v1/courses/:id/launch-url         Signed iframe URL to an attempt's SCO (?attemptId=&scoId=)

GET    /api/v1/courses/:id/versions           Releases, newest first (the course changelog)
POST   /api/v1/courses/:id/versions           Publish a new release (multipart; label / bump / releaseNotes / activate)
GET    /api/v1/courses/:id/versions/diff      Metadata + SCO + asset diff (?from=&to=, defaults to live vs previous)
GET    /api/v1/courses/:id/versions/:number   One release
PATCH  /api/v1/courses/:id/versions/:number   Edit its release notes
POST   /api/v1/courses/:id/rollback           Make an existing release live again ({ version })

POST   /api/v1/topics                         Create a topic (learning path)
GET    /api/v1/topics                         List topics
GET    /api/v1/topics/:id                     Full tree: chapters → lessons, with each lesson's access tier
PATCH  /api/v1/topics/:id                     Rename / re-slug / edit
DELETE /api/v1/topics/:id                     Delete a topic with its chapters and lessons
POST   /api/v1/topics/:id/chapters            Add a chapter ({ title, position? })
PATCH  /api/v1/chapters/:id                   Rename / reorder a chapter
DELETE /api/v1/chapters/:id                   Delete a chapter and its lessons
POST   /api/v1/chapters/:id/lessons           Add a lesson ({ courseId, accessTier?, position? })
PATCH  /api/v1/lessons/:id                    Reorder / retier / move to another chapter
DELETE /api/v1/lessons/:id                    Remove a lesson (the course stays)
GET    /api/v1/topics/:id/outline             Learner view: every lesson with `locked` (?learnerId)
GET    /api/v1/topics/:id/progress?learnerId= Completed lessons, chapters, exams and topic

POST   /api/v1/entitlements                   Grant a learner a topic's paid lessons
GET    /api/v1/entitlements?learnerId=        A learner's grants (?topicId, ?status)
POST   /api/v1/entitlements/check             May this learner launch this lesson?
DELETE /api/v1/entitlements/:id               Revoke a grant

POST   /api/v1/exams                          Attach a quiz or final exam (questions, or a SCORM courseId)
GET    /api/v1/exams?topicId=                 A topic's exams
GET    /api/v1/exams/:id                      Questions without answers (?includeAnswers=true)
PATCH  /api/v1/exams/:id                      Edit questions, passing score, attempt limit, tier
DELETE /api/v1/exams/:id                      Delete an exam and its attempts
POST   /api/v1/exams/:id/attempts             Submit answers → graded attempt
GET    /api/v1/exams/:id/attempts             Graded attempts, newest first (?learnerId)

POST   /api/v1/dispatches                     Dispatch a lesson, chapter or topic to an external LMS (domains, limits, expiry)
GET    /api/v1/dispatches                     Dispatches, newest first (?lessonId, ?chapterId, ?topicId, ?groupId)
GET    /api/v1/dispatches/:id                 A dispatch with its registration count
PATCH  /api/v1/dispatches/:id                 Enable / disable, change limits, rotate the key
DELETE /api/v1/dispatches/:id                 Revoke: ends every launch from the external LMS
GET    /api/v1/dispatches/:id/download        The SCORM package to upload to that LMS
POST   /api/v1/dispatches/:id/launch          Called by the package (dispatch key, no API key)
POST   /api/v1/dispatch-groups                Group a lesson's, chapter's or topic's dispatches to many portals
GET    /api/v1/dispatch-groups                Groups, newest first (?lessonId, ?chapterId, ?topicId)
GET    /api/v1/dispatch-groups/:id            A group with its dispatch counts
PATCH  /api/v1/dispatch-groups/:id            Rename; enable / disable / re-key every dispatch in it
DELETE /api/v1/dispatch-groups/:id            Revoke every dispatch in the group

POST   /api/v1/courses/:id/attempts           Start or resume a learner attempt
GET    /api/v1/attempts/:id                   Attempt state (objectives, interactions)
GET    /api/v1/attempts/:id/runtime           Rehydrate CMI for a (re)launched SCO
POST   /api/v1/attempts/:id/commit            Batched SetValue commit (+ terminate; optional idempotent `seq`)
POST   /api/v1/attempts/:id/sync              Replay an offline commit queue (applied / duplicate / conflict)

POST   /api/v1/auth/attempt-token             Mint a short-lived, attempt-scoped JWT
GET    /api/v1/runtime.js                     Drop-in SCORM 1.2 / 2004 browser bridge (hydrated with ?attemptId&token)
GET    /api/v1/play/:attemptId                Hydrated iframe player page (?replay=1 for session capture)

GET    /api/v1/analytics/overview
GET    /api/v1/analytics/trends               Daily started/completed/passed/failed series (?days=30&courseId=)
GET    /api/v1/analytics/courses/:id
GET    /api/v1/analytics/courses/:id/scores   Score histogram + mean/median (?bins=10)
GET    /api/v1/analytics/learners/:id
GET    /api/v1/analytics/dispatches/:id       One portal: users, avg completion %, certificates
GET    /api/v1/analytics/dispatch-groups/:id  Totals + per-portal leaderboard across a group

GET    /api/v1/exports                        Exportable datasets and their columns
GET    /api/v1/exports/:dataset               attempts / interactions / certificates as NDJSON or CSV (?since&cursor&limit)

GET    /api/v1/xapi/about                     LRS version discovery (unauthenticated)
POST   /api/v1/xapi/statements                Store one statement or a batch
PUT    /api/v1/xapi/statements?statementId=   Store a statement under a known id
GET    /api/v1/xapi/statements                Query statements (filters + paging)
GET    /api/v1/xapi/activities/state          Fetch a state doc, or list state ids
PUT    /api/v1/xapi/activities/state          Replace a state document
POST   /api/v1/xapi/activities/state          Merge into a state document
DELETE /api/v1/xapi/activities/state          Delete one or all state documents
GET    /api/v1/xapi/activities/profile        Fetch an activity profile, or list ids
PUT    /api/v1/xapi/activities/profile        Replace an activity profile document
POST   /api/v1/xapi/activities/profile        Merge into an activity profile document
DELETE /api/v1/xapi/activities/profile        Delete an activity profile document
GET    /api/v1/xapi/agents/profile            Fetch an agent profile, or list ids
PUT    /api/v1/xapi/agents/profile            Replace an agent profile document
POST   /api/v1/xapi/agents/profile            Merge into an agent profile document
DELETE /api/v1/xapi/agents/profile            Delete an agent profile document
GET    /api/v1/xapi/activities                Canonical Activity for an IRI
GET    /api/v1/xapi/agents                    Person view of one agent

POST   /api/v1/cmi5/courses                   Import a cmi5 course (ZIP or bare cmi5.xml)
POST   /api/v1/cmi5/courses/validate          Validate a course structure without importing
GET    /api/v1/cmi5/courses                   List cmi5 courses
GET    /api/v1/cmi5/courses/:id               Course, AUs, and block structure
DELETE /api/v1/cmi5/courses/:id               Delete a course and its registrations
POST   /api/v1/cmi5/registrations             Register a learner (actor or learnerId)
GET    /api/v1/cmi5/registrations/:id         Per-AU progress + course satisfaction
POST   /api/v1/cmi5/registrations/:id/launch  Launch an AU → launch URL
POST   /api/v1/cmi5/registrations/:id/waive   Waive an AU's moveOn requirement
GET    /api/v1/cmi5/learner-preferences       Read a learner's cmi5LearnerPreferences
PUT    /api/v1/cmi5/learner-preferences       Set language / audio preferences
POST   /api/v1/cmi5/fetch                     One-time fetch URL → LRS auth token (AU-facing)
GET    /api/v1/cmi5/content/:token/*          Engine-hosted AU files (AU-facing)

POST   /api/v1/webhooks                       Register an endpoint (returns its secret)
GET    /api/v1/webhooks                       List endpoints
GET    /api/v1/webhooks/event-types           Event types you can subscribe to
PATCH  /api/v1/webhooks/:id                   Change url / events / enabled
DELETE /api/v1/webhooks/:id                   Delete an endpoint and its delivery log
POST   /api/v1/webhooks/:id/rotate-secret     Replace the signing secret
POST   /api/v1/webhooks/:id/test              Send a signed webhook.test event
GET    /api/v1/webhooks/:id/deliveries        Delivery log (filter by status / event)
POST   /api/v1/webhooks/deliveries/:id/retry  Re-send a delivery, incl. dead-lettered ones

GET    /api/v1/events/stream                  Live engine events over SSE (`?types=` to filter)

GET    /api/v1/plugins                        Installed plugins
GET    /api/v1/plugins/analytics/activity     Live per-minute event counts (analytics plugin)

GET    /api/v1/certificates                   List certificates (filter by learner / course / topic / status)
GET    /api/v1/certificates/:id               One certificate
GET    /api/v1/certificates/:id/pdf           The certificate PDF (`?download=1` to save)
POST   /api/v1/certificates/:id/revoke        Revoke (verification then reports it invalid)
POST   /api/v1/certificates/:id/reissue       Re-issue with a new serial (409 if no longer eligible)
GET    /api/v1/certificates/verify/:serial    Public check of a printed certificate code
GET    /api/v1/attempts/:id/certificate       The attempt's certificate (attempt token OK)
GET    /api/v1/attempts/:id/certificate/pdf   Its PDF (attempt token via header or `?token=`)
POST   /api/v1/attempts/:id/certificate       Issue now (idempotent; 409 if not eligible)
GET    /api/v1/topics/:id/certificate/:learnerId  A learner's certificate for a completed topic
POST   /api/v1/topics/:id/certificate         Issue it now ({ learnerId }; 409 until completed)

GET    /api/v1/ai/providers                   AI provider configs (keys never returned)
PUT    /api/v1/ai/providers/:feature          Set provider/model/key for default|insights|summary|recommendations
DELETE /api/v1/ai/providers/:feature          Remove a config
POST   /api/v1/ai/providers/test              Check a provider + key without storing it
POST   /api/v1/ai/insights                    Insights / summary / recommendations (course, topic or tenant)
GET    /api/v1/ai/usage                       This month's tokens, cost and cap status per config
GET    /api/v1/ai/calls                       AI call audit log (`?format=csv` to export)
```

Auth: `X-API-Key: <api-key>` for tenant calls (the LRS included); a short-lived,
attempt-scoped JWT for the browser player's runtime calls. Every LRS request
except `/xapi/about` must also send `X-Experience-API-Version: 1.0.3`.

### Package validation (API + CLI)

`POST /courses/validate` and the `scormflow` CLI run the same validator, which
never extracts or stores anything:

```bash
npx @scormflow/server validate course.zip            # human-readable report
npx @scormflow/server validate *.zip --json --strict # CI: exit 1 on warnings too
```

| Category | Checks |
|----------|--------|
| structure | readable ZIP, `imsmanifest.xml` at the root (spots a course zipped inside its folder), unsafe `..` paths, OS junk files |
| manifest | well-formed XML, version detection, duplicate identifiers, items pointing at undeclared resources, broken dependencies, default organization, 1.2 mastery score range |
| resources | every SCO launch file present (query strings, `%20` and `xml:base` resolved), `<file>` entries present, case-only mismatches that break on Linux / S3 |
| runtime | content looks for the right API (`API` vs `API_1484_11`), no SCORM 1.2 data model elements in a 2004 package or vice versa (version-agnostic wrappers are recognised) |
| accessibility | `<html lang>`, `<img alt>`, `<title>` in HTML pages |
| assets | files over 50 MiB, packages over 500 MiB, images over 1 MiB, BMP / TIFF, Flash / Shockwave / Silverlight / Java applets |

Each issue has a stable `code`, a `severity` (`error`, `warning`, `info`), a
`category` and an optional `path`. Only errors make a package invalid. The CLI
also validates cmi5 packages (`cmi5.xml` + AU launch files) and exits `0` valid,
`1` invalid, `2` on usage or I/O errors. In code: `validateScormPackage(buffer,
{ accept: 'any' })`.

### Course versioning

Courses are released like software. The first upload is release `1.0`;
`POST /courses/:id/versions` publishes the next one (`1.1`, or `2.0` with
`bump=major`, or any `label` you pass) under its own storage prefix, so every
release stays launchable:

```bash
curl -X POST $ENGINE/api/v1/courses/$COURSE/versions -H "X-API-Key: $KEY" \
  -F file=@course-v2.zip -F releaseNotes="New quiz, fixed module 3 typo"
curl "$ENGINE/api/v1/courses/$COURSE/versions/diff" -H "X-API-Key: $KEY"     # live vs previous
curl -X POST $ENGINE/api/v1/courses/$COURSE/rollback -H "X-API-Key: $KEY" \
  -H "content-type: application/json" -d '{"version":1}'
```

- **Pinned attempts.** An attempt remembers the release it launched on; its
  content, `/play` launch file and SCO hrefs keep coming from that release
  after a publish or rollback. New attempts get the live release.
- **Diffs** compare metadata, the SCO list (by manifest identifier) and every
  file (by SHA-256, hashed while the package is extracted), and list
  `breakingChanges` — removed SCOs, SCOs launching a different file, a SCORM
  edition change.
- **Rollback** only moves the course's live pointer; nothing is re-uploaded.
  `activate=false` stages a release without making it live.
- Events: `course.version.published`, `course.version.rolled_back`.
- Courses uploaded before versioning get a baseline release `1.0` (no file
  inventory, so its asset diff is `null`) the first time you publish to them.

### Topics, chapters and lessons

Group uploaded courses into learning paths: a **topic** holds ordered
**chapters**, a chapter holds ordered **lessons**, and each lesson points at
one course. The hierarchy is optional — courses stay launchable on their own —
and one course can back several lessons.

```bash
curl -X POST $ENGINE/api/v1/topics -H "X-API-Key: $KEY" \
  -H "content-type: application/json" -d '{"title":"Workplace Safety"}'     # slug: workplace-safety
curl -X POST $ENGINE/api/v1/topics/$TOPIC/chapters -H "X-API-Key: $KEY" \
  -H "content-type: application/json" -d '{"title":"Fire"}'
curl -X POST $ENGINE/api/v1/chapters/$CHAPTER/lessons -H "X-API-Key: $KEY" \
  -H "content-type: application/json" -d "{\"courseId\":\"$COURSE\"}"
```

- **Order** is a 0-based `position`. Sending one on create or `PATCH` moves the
  item there and renumbers its siblings; past-the-end positions append.
  `PATCH /lessons/:id` with `chapterId` moves a lesson to another chapter.
- **Access tier** (`free` / `paid`) defaults to the demo rule: the first lesson
  of the first chapter is `free`, every other lesson `paid`.
- A course used by any lesson can't be deleted (`409 course_in_use`); remove
  the lessons first.

### Entitlements (paid lessons)

`paid` lessons open only for learners holding an active entitlement for the
topic. The engine takes no payments: your checkout (Stripe, a coupon, an admin
screen…) grants and revokes entitlements, and the engine enforces them.

```bash
curl -X POST $ENGINE/api/v1/entitlements -H "X-API-Key: $KEY" -H "content-type: application/json" \
  -d "{\"learnerId\":\"u-42\",\"topicId\":\"$TOPIC\",\"source\":\"stripe\",\"expiresAt\":\"2027-11-01T00:00:00Z\"}"
curl "$ENGINE/api/v1/topics/$TOPIC/outline?learnerId=u-42" -H "X-API-Key: $KEY"   # per-lesson `locked`
curl -X POST $ENGINE/api/v1/courses/$COURSE/attempts -H "X-API-Key: $KEY" \
  -H "content-type: application/json" -d "{\"learnerId\":\"u-42\",\"lessonId\":\"$LESSON\"}"
```

- Pass `lessonId` when starting an attempt to enforce the gate: a paid lesson
  without an entitlement is `403 locked` (with `details.lessonId` / `topicId`).
  Launching a course without `lessonId` is not gated.
- The attempt remembers its lesson, so its runtime, commit and sync calls
  answer the same `403 locked` once the grant is revoked or expires.
- `POST /entitlements/check` answers the same question without starting
  anything (`allowed`, `reason`: `free` / `entitled` / `no_entitlement`).
- A grant past its `expiresAt` reports `expired`; `DELETE /entitlements/:id`
  marks it `revoked`. Attempts already running are not interrupted.

### Exams

A chapter can have one quiz and a topic one final exam, graded by the engine
rather than by a SCORM package. Questions are `single_choice`,
`multiple_choice`, `true_false` or `short_answer`; each is worth `points`
(default 1) and is all-or-nothing.

```bash
curl -X POST $ENGINE/api/v1/exams -H "X-API-Key: $KEY" -H "content-type: application/json" -d "{
  \"scope\":\"topic\",\"parentId\":\"$TOPIC\",\"title\":\"Final exam\",\"passingScore\":80,\"maxAttempts\":3,
  \"questions\":[{\"id\":\"q1\",\"type\":\"true_false\",\"prompt\":\"Passwords may be shared.\",\"answer\":false},
               {\"id\":\"q2\",\"type\":\"short_answer\",\"prompt\":\"Name the EU regulation.\",\"answer\":[\"GDPR\"]}]}"
curl -X POST $ENGINE/api/v1/exams/$EXAM/attempts -H "X-API-Key: $KEY" -H "content-type: application/json" \
  -d '{"learnerId":"u-42","answers":{"q1":false,"q2":"gdpr"}}'   # → { number, score: 100, passed: true, results }
```

- `GET /exams/:id` leaves out the answers unless `?includeAnswers=true`.
- Short answers match an accepted answer ignoring case and extra whitespace.
  The score is the percentage of points earned; `passed` is `score >= passingScore`.
- Exams are `paid` unless created with `"accessTier":"free"`, so submitting
  needs an active entitlement (`403 locked`, `details.examId` / `topicId`).
- After `maxAttempts` submissions a learner gets `409 max_attempts_reached`.
  `timeLimitMinutes` is for your UI; the engine doesn't time submissions.

An exam can instead be a SCORM package: create it with a `courseId` and no
`questions`, and learners take it by starting an attempt on that course.

```bash
curl -X POST $ENGINE/api/v1/exams -H "X-API-Key: $KEY" -H "content-type: application/json" \
  -d "{\"scope\":\"topic\",\"parentId\":\"$TOPIC\",\"title\":\"Final exam\",\"courseId\":\"$COURSE\",\"passingScore\":80}"
```

- Every attempt on the course that finishes (a suspend doesn't count) becomes
  an exam attempt with its `attemptId` and emits `exam.passed` / `exam.failed`.
- The package's own passed/failed wins; otherwise a completed attempt passes
  when its score reaches `passingScore`. `score` is null if it reported none.
- Starting the course checks the exam's tier (`403 locked`) and `maxAttempts`
  (`409 max_attempts_reached`); `POST /exams/:id/attempts` answers `409 package_exam`.
- A course delivers at most one exam, and can't be deleted while it does.

### Topic completion

A lesson is completed once any attempt on its course is completed and not
failed; a chapter once all its lessons are and its quiz, if any, is passed; a
topic once every chapter with content is and its final exam, if any, is
passed. The engine emits `lesson.completed`, `chapter.completed` and
`topic.completed` the moment each happens, once per learner, and a completed
topic gets its certificate (see Certificates).

```bash
curl "$ENGINE/api/v1/topics/$TOPIC/progress?learnerId=u-42" -H "X-API-Key: $KEY"
# → { completed, completedAt, lessonsCompleted, lessonsTotal, finalExam, chapters: [{ completed, quiz, lessons }] }
```

Lessons aren't tracked per attempt, so a course used by two lessons completes
both.

### SCORM dispatch

Dispatch a lesson to a third-party LMS: download a small SCORM package, upload
it there, and every launch from that LMS still runs and is tracked here.

```bash
curl -X POST $ENGINE/api/v1/dispatches -H "X-API-Key: $KEY" -H "content-type: application/json" \
  -d "{\"lessonId\":\"$LESSON\",\"allowedDomains\":[\"lms.acme.com\"],\"maxRegistrations\":500}"
curl -o fire-safety.zip $ENGINE/api/v1/dispatches/$DISPATCH/download -H "X-API-Key: $KEY"
```

- The package holds a manifest and a loader page, not the content. The loader
  reads the learner from the LMS's SCORM API, starts an attempt through
  `POST /dispatches/:id/launch` with the dispatch key and frames `/play`. Each
  commit is mirrored back into the LMS, so it records the same status and score.
- Download through the engine's public URL: the loader calls back to the host
  the download was made from.
- Dispatched attempts carry `dispatchId` and `portal` (the launching hostname).
  Learners are scoped to the dispatch, and the dispatch is their access grant:
  `paid` lessons launch without an entitlement.
- Dispatch a whole topic with `topicId` instead: the package has an item per
  chapter and one SCO per lesson, each launching with its `lessonId`. All its
  lessons must share a SCORM version (`409 mixed_scorm_versions`), and a
  learner's `avgCompletionPct` is averaged over the topic's courses.
- `chapterId` dispatches a single chapter the same way, as one item with its
  lessons.
- `download?embed=1` packs each lesson's course (its current release) into the
  package for LMSs that can't frame the engine. The loader runs it from the
  package on the engine's `runtime.js` bridge and passes every accepted
  SetValue / Commit / Terminate on to the LMS. Launches and tracking still go
  through the engine, but the content itself is out of its hands: re-download
  after publishing a new release. Releases recorded without a file list get
  `409 content_not_embeddable`, content over 1 GiB `409 package_too_large`.
- `PATCH` with `enabled: false`, an `expiresAt` in the past or `DELETE` stops new
  launches and the runtime calls of attempts in progress (`403
  dispatch_inactive`). `rotateKey: true` invalidates every package downloaded
  before. A new learner past `maxRegistrations` gets `403
  registration_limit_reached`; a launch from outside `allowedDomains` gets `403
  domain_not_allowed`.
- To roll one lesson, chapter or topic out to many portals, create a dispatch group
  (`lessonId`, `chapterId` or `topicId`) and one dispatch per portal with its `groupId`. `PATCH /dispatch-groups/:id` with
  `enabled` or `rotateKeys: true` applies to every dispatch in it that isn't
  revoked; `DELETE` revokes them all.
- `GET /analytics/dispatches/:id` reports a portal's `users`, `avgCompletionPct`
  (each learner's best attempt: 100 once completed, else `progress_measure`)
  and `certificatesIssued`; `GET /analytics/dispatch-groups/:id` adds totals
  across the group and lists the portals busiest first.

### xAPI attachments

Send statements with attachment bodies as `multipart/mixed`: the statement JSON
first, then one part per body with `Content-Transfer-Encoding: binary` and
`X-Experience-API-Hash: <sha2>`. The LRS checks each body against its hash and
against the statements' `attachments` list (bodies may be omitted only for
attachments that carry a `fileUrl`), then stores it content-addressed under
`tenants/<id>/xapi-attachments/`. `GET /xapi/statements?attachments=true`
returns the same `multipart/mixed` shape. Signature attachments (JWS
RS256/384/512) must sign the statement they are attached to and are verified
when they embed an `x5c` certificate.

### Suspend and resume

When SCORM content sets `cmi.exit` (`cmi.core.exit` in 1.2) to `suspend` and
then terminates, the commit returns `suspended: true` and the attempt stays
`IN_PROGRESS`: the session time is banked as `total_time`, and the next
`POST /courses/:id/attempts` for that learner resumes the same attempt with
`entry: "resume"` and its location and `suspend_data` intact. Any other exit
finalizes the attempt, and the next start opens a new one. The `/play` page
seeds `entry` and the learner id / name, so content can tell a resume from a
first launch.

### Multi-SCO courses

`scoId` is a SCO's manifest `identifier` everywhere it is public — the course's
`scos[].identifier` / `primaryScoId`, the `scoId` of `POST /courses/:id/attempts`,
`/play?scoId=`, `launch-url?scoId=` and the `scoId` in attempt events. Attempts
resume per SCO, and an unknown SCO is a 404 `sco_not_found`. (A SCO row `id` is
also accepted when starting an attempt.)

`GET /courses/:id/launch-url?attemptId=…` returns `{ launchUrl, token, expiresAt,
scoId }` for an SDK player iframe. The token rides in `?token=`; the content
route turns it into the `sf_attempt` cookie for the SCO's relative assets
(`SameSite=None; Secure; Partitioned` over HTTPS, so cross-site embeds work).

### cmi5

The engine plays the cmi5 LMS role end to end. `launch` abandons any session the
learner left open on that AU, opens a new one, writes `LMS.LaunchData`, records
`launched`, and returns the AU URL with `endpoint`, `fetch`, `actor`,
`registration` and `activityId` attached. The AU redeems the fetch URL once for
an auth token and sends it to the built-in LRS as `Authorization: Basic …`.

Statements sent under that token are checked against the cmi5 statement rules
before they are stored — `initialized` first, nothing after `terminated`, no
LMS-only verbs, matching actor / registration / session id, the cmi5 and moveon
categories, `completed` / `passed` once per registration, masteryScore checks,
no moveOn verbs in Browse / Review mode — and a violation is a `403`. A token
also only reaches its own learner and registration. When every AU in a block
meets its moveOn criterion the engine records `satisfied` for that block, and
when every AU in the course does, for the course.

Learner preferences (`languagePreference`, `audioPreference`) are stored as the
`cmi5LearnerPreferences` Agent Profile document, where AUs read them through the
LRS. Set them with `PUT /cmi5/learner-preferences`, or pass
`learnerPreferences` when creating a registration.

Session tokens and hosted-content links live for `JWT_ATTEMPT_TTL_SECONDS`.

### Webhooks

Register an endpoint with the events it wants (or `*`):

```bash
curl -X POST $ENGINE/api/v1/webhooks -H "X-API-Key: $KEY" -H "content-type: application/json" \
  -d '{"url":"https://example.com/hooks/scormflow","events":["course.completed","cmi5.course.satisfied"]}'
```

Events: `attempt.started`, `attempt.suspended`, `attempt.terminated`, `course.completed`,
`course.passed`, `course.failed`, `score.updated` (SCORM attempts — each fires on
the transition, not on every commit); `objective.mastered` (a SCORM objective's
success status first becomes `passed`, matched by objective id);
`certificate.issued`, `certificate.revoked`, `certificate.reissued`; `entitlement.granted`, `entitlement.revoked`;
`exam.passed`, `exam.failed` (each graded submission or finished package exam attempt); `quiz.failed`
(sent with `exam.failed` when the exam is a chapter quiz); `lesson.completed`,
`chapter.completed`, `topic.completed` (once per learner); `dispatch.created`, `dispatch.launched`
(every launch from the external LMS, with `portal` and `resumed`), `dispatch.completed` (a dispatched
attempt first completes without failing), `dispatch.revoked`; `course.version.published`,
`course.version.rolled_back`; `cmi5.session.terminated`, `cmi5.session.abandoned`, `cmi5.au.waived`,
`cmi5.block.satisfied`, `cmi5.course.satisfied`; `xapi.statement.stored` (once
per newly stored LRS statement — including cmi5 and LMS-issued ones, never for a
duplicate resend; `data.statement` is the stored statement); and `webhook.test`.

Each delivery is a JSON `POST` of `{ id, type, createdAt, data }` with
`ScormFlow-Signature: t=<unix>,v1=<hex>` — HMAC-SHA256 over `"<t>.<raw body>"`
with the endpoint secret. Verify it against the raw body before trusting the
event (`verifySignature` here, or `verifyWebhookSignature` in `@scormflow/sdk`).
A 2xx acknowledges it. Anything else — including redirects and timeouts — is
retried with exponential backoff (`WEBHOOK_RETRY_BASE_SECONDS` × 2ⁿ, capped at 6 h)
until `WEBHOOK_MAX_ATTEMPTS`, then the delivery is parked as `FAILED` (the
dead-letter state) and can be re-sent from the delivery log. Delivery is
at-least-once: dedupe on the event `id`.

Retries are picked up by an in-process poller (`WEBHOOK_WORKER_INTERVAL_MS`) that
the server entrypoint starts; when embedding, pass `startWebhookWorker: true` to
`buildApp`. Deliveries are claimed with a lease, so several engine instances can
share one database. Endpoint URLs on localhost / private / link-local addresses
are refused unless `WEBHOOK_ALLOW_PRIVATE_URLS=true`; this check does not resolve
DNS, so pair it with egress filtering if tenants are untrusted.

### Event bus and live events

Services never call webhooks (or anything else) directly: they publish to the
engine's event bus, which stamps each event with an id and timestamp and hands
it to two kinds of receivers. **Subscribers** do work — the webhook dispatcher
is one — and each event reaches one engine instance. **Listeners** observe —
the live stream below is one — and run on every instance.

`EVENT_BUS_DRIVER=memory` (the default) keeps events in-process.
`EVENT_BUS_DRIVER=redis` (with `REDIS_URL`, Redis 6.2+) carries them over a Redis
stream: subscribers read through a consumer group, so a cluster sends each
webhook once; an event whose subscriber fails stays pending, is retried once it
has been idle for a minute, and after five deliveries is copied to
`<stream>:dead`. The Redis client is built in (RESP over `node:net`/`node:tls`),
so there is no extra dependency. Embedders can attach their own subscribers:

```ts
const app = await buildApp({ env });
app.events.subscribe('crm-sync', async (event) => {
  if (event.type === 'course.completed') await crm.markComplete(event.data.attemptId);
}); // idempotent on event.id — redelivery is possible with Redis
```

`GET /api/v1/events/stream` (API key) is a Server-Sent Events feed of the
tenant's events, each message carrying the same `{ id, type, createdAt, data }`
a webhook receives — handy for dashboards that don't want a public endpoint.
Filter with `?types=course.completed,certificate.issued`. Events are not
replayed after a reconnect (webhooks are the durable channel); idle streams get
a `: ping` comment every `EVENT_STREAM_HEARTBEAT_SECONDS`.

```bash
curl -N $ENGINE/api/v1/events/stream -H "X-API-Key: $KEY"
```

### Plugins

A plugin bundles event handlers and API routes behind one name, using only the
context the engine hands it — the bus, database, storage, env and a tagged logger:

```ts
import { analyticsPlugin, buildApp, definePlugin } from '@scormflow/server';

const slack = definePlugin({
  name: 'slack',
  setup(ctx) {
    // Work: once per event across a cluster (bus name `plugin:slack:notify`).
    ctx.subscribe('notify', (e) => postToSlack(`${e.data.learnerId} finished`), { types: ['course.completed'] });
    // Routes: mounted at /api/v1/plugins/slack, API key required, rate limited.
    ctx.routes((r) => r.get('/status', async (req) => ({ tenant: req.tenantId })));
    ctx.onClose(() => slackClient.close());
  },
});

const app = await buildApp({ env, plugins: [analyticsPlugin(), slack] });
```

`ctx.listen` observes events on every instance instead. Plugins are set up in
order while the app is built; a `setup` that throws fails `buildApp`, and names
must be unique and URL-safe. `GET /api/v1/plugins` lists what is installed.

The built-in `analyticsPlugin({ retentionMinutes })` (default 60) counts each
tenant's events per minute; `GET /api/v1/plugins/analytics/activity?minutes=15`
returns totals by type plus a minute-by-minute timeline. Counts are in memory
(every instance counts every event on a Redis bus) and restart from zero with
the process. Docker users without code turn built-ins on with `PLUGINS=analytics`.

### Certificates

The first time an attempt is completed and not failed (SCORM 1.2 `passed` /
`completed`; SCORM 2004 `completion_status=completed` with any `success_status`
but `failed`), the engine issues a certificate for it and emits
`certificate.issued` (with `dispatchId` and `portal` when the learner came in
through a dispatch, else null). Each attempt gets at most one. The learner's name, the
course title and the score (scaled × 100, else raw within min/max) are
snapshotted at issue time, and the PDF — one landscape A4 page in the
standard Helvetica fonts, with no PDF library involved — is rendered on demand
from them. Issuing never fails a commit; if it errors, the error is logged and
`POST /attempts/:id/certificate` issues it later (the same call backfills
attempts that finished before certificates were turned on).

Every certificate prints a serial like `7KQ2-M9XD-4TPA`. `GET
/certificates/verify/:serial` needs no credentials and returns only what is
printed, plus whether it has been revoked; set `CERTIFICATE_VERIFY_BASE_URL` to
your own verification page to have its link (`<base>/<serial>`) printed too.
A learner-facing page can fetch `/attempts/:id/certificate[/pdf]` with the
attempt's player token. Turn the feature off with `CERTIFICATES_ENABLED=false`.

A learner who completes a topic also gets one topic certificate, printed with
the topic title and the final exam's best score; it has a `topicId` and no
`attemptId` / `courseId`. Read it with `GET /topics/:id/certificate/:learnerId`,
and issue it after the fact with `POST /topics/:id/certificate` (`{ learnerId }`,
`409 topic_not_completed` until the topic is done).

Issuing is idempotent, so a certificate is only replaced on request: `POST
/certificates/:id/reissue` gives it a new serial and issue date, re-reads the
learner's name, the score and the title, and lifts any revocation. The old
serial stops verifying. The attempt must still qualify (`409
attempt_not_eligible`), or for a topic certificate the topic must still be
completed (`409 topic_not_completed`). Emits `certificate.reissued` with the
`previousSerial`.

### AI analytics (bring your own AI)

Set `AI_MASTER_KEY` and each tenant can plug in its own model — OpenAI,
Anthropic, Gemini, Mistral, Groq, Together, Azure OpenAI, AWS Bedrock, a local
Ollama, any OpenAI-compatible endpoint, or your own HTTP service.
The engine never bundles or proxies a default model.

```bash
curl -X PUT $ENGINE/api/v1/ai/providers/default -H "X-API-Key: $KEY" \
  -H 'content-type: application/json' \
  -d '{"provider":"anthropic","model":"claude-sonnet-5-5","apiKey":"sk-ant-…","monthlyTokenCap":2000000}'

curl -X POST $ENGINE/api/v1/ai/insights -H "X-API-Key: $KEY" \
  -H 'content-type: application/json' -d '{"kind":"insights","courseId":"<id>"}'
```

- **Grounded in aggregates, not people.** The model sees outcome rates, where
  unfinished attempts stopped (`lesson_location`), the most-failed objectives
  and most-missed questions (with common wrong answers) over the latest 500
  attempts — never learner ids, names or attempt ids. Course insights also get
  the session-replay **journey** of the latest 100 attempts: share of attempts
  reaching each location in course order, dwell, interactions, drop-offs, and
  the steepest falls in reach (*"reach falls 50% after slide-08"*).
- **Cohorts.** Pass `topicId` instead of `courseId` to ask about one topic's
  learners: the same aggregates over its lessons' courses, plus those courses
  ranked by completion. Omit both for the whole tenant.
- **PII redaction.** Emails, card numbers, SSNs, IPs and phone numbers in the
  prompt (course text, typed answers, your question) become `[EMAIL]` etc.
  before it leaves. Turn it off per config (`redactPii: false`) for local models.
- **Keys encrypted at rest.** Envelope encryption: a random AES-256-GCM data
  key per stored key, wrapped by a per-tenant key derived from `AI_MASTER_KEY`.
  Keys are write-only; responses show only `keyHint`. `POST /ai/providers/test`
  checks a key without storing it.
- **Per-feature scoping.** Configs for `insights`, `summary` and
  `recommendations` override `default`, each with its own key and budget.
- **Cost controls.** A monthly token cap per config (429 `ai_budget_exceeded`
  once spent), `ai.budget.alert` at `alertThreshold` and at the cap, and an
  `enabled` kill-switch. Give `inputCostPerMTok` / `outputCostPerMTok` to get
  USD costs. The cap is checked before each call, so concurrent calls can
  overshoot it slightly.
- **Audit.** Every call — succeeded, failed or blocked — is logged with the
  prompt's SHA-256, provider, model, tokens and cost (`GET /ai/calls`, CSV export).

Provider URLs on private networks (a local Ollama) need `AI_ALLOW_PRIVATE_URLS=true`.

| Provider | `baseUrl` | `apiKey` |
|---|---|---|
| `azure_openai` | resource endpoint, `https://<resource>.openai.azure.com` (v1 API) | resource key; `model` is the deployment name |
| `bedrock` | `https://bedrock-runtime.<region>.amazonaws.com` (Converse API) | Bedrock API key, or IAM `ACCESS_KEY_ID:SECRET[:SESSION_TOKEN]` (SigV4-signed) |
| `groq`, `together` | optional | required |
| `custom_http` | the exact URL to POST to | optional bearer token |

`custom_http` sends `{ model, system, prompt, maxTokens }` and expects
`{ text, inputTokens?, outputTokens?, model? }` — put it in front of an AI
gateway or an in-house model service.

### Session replay

`GET /attempts/:id/replay` reconstructs what a learner did — *launched →
slide 2 → answered q1 wrong → tab hidden 4 min → suspended → resumed → passed*
— as an ordered timeline. Nothing extra needs recording for the basic version:
every commit's CMI state is already in the commit log, and diffing consecutive
commits recovers location, status, score, progress, interaction, objective and
suspend / resume changes.

For what happens *between* commits, a player can opt in to capture and post
batches to `POST /attempts/:id/replay/events` with its attempt token:
`page.hidden` / `page.visible`, `idle.start` / `idle.end`, `navigation`,
`pointer` (x / y relative to the content frame), `media.play|pause|ended`, or
any content-defined name such as `quiz.skipped`. Events carry a client id, so
a retried batch is stored once.

- **Visits.** Per-location enter / leave times and *active* seconds — suspended
  stretches, hidden tabs, idle time and silences over 30 minutes don't count.
- **Engagement score.** 0–100 from progress (0.4), focus — share of open time
  the tab was visible and not idle (0.3), and interactivity — interactions per
  active minute (0.3). Components without data are left out and the rest
  reweighted, so a course without capture is scored on what is known.
- **Course heatmap.** `GET /courses/:id/heatmap` folds the latest attempts
  (default 50, at most 200) into per-location reach, dwell, interactions,
  drop-offs (where unfinished attempts stopped) and a 10 × 10 pointer grid.

Without the SDK, add `replay=1` (and `pointer=1` for click positions) to the
`/play/:attemptId` URL or the hydrated `runtime.js` URL, and the served bridge
captures the same events itself — tab visibility, idle stretches, navigation
the moment the location changes, and media playback inside engine-hosted
(same-origin) content — and drains them on `Terminate`. Hosts that configure
`window.__SCORMFLOW__` themselves set `replay: { pointer?, idleMs?, flushMs? }`.

Timelines are rebuilt on read; nothing is precomputed. Turn capture off with
`REPLAY_CAPTURE_ENABLED=false`.

### Warehouse export

`GET /exports/:dataset` returns `attempts`, `interactions`, `certificates` or
the LRS's xAPI `statements` as flat rows — NDJSON by default, CSV with `?format=csv` — ready for
`bq load`, Snowflake `COPY INTO` or Redshift `COPY`. `GET /exports` lists each
dataset's columns and types so the warehouse table can be created up front.
Learner ids are your external ids, SCO ids the manifest identifiers.
Statement rows are keyed by statement id and carry the whole statement as a
JSON string in `statement`; voided statements are included, and the voiding
statement names its target in `voidsStatementId`.

Rows come back in id order, up to `?limit` (default 1000, at most 10000) per
page; follow the `X-Next-Cursor` header as `?cursor=` until it is empty. For
incremental loads pass `?since=<ISO time>` — the start of your previous run —
to get only rows created or changed after it (attempts by start, commit or
finish time, certificates by issue or revocation time, statements by stored
time), and upsert on `id`.

```bash
curl -H "X-API-Key: $KEY" "$ENGINE/api/v1/exports/attempts?since=2026-11-20T00:00:00Z" > attempts.ndjson
bq load --source_format=NEWLINE_DELIMITED_JSON lms.attempts attempts.ndjson
```

To land the files in a bucket instead, `POST /exports/:dataset/push` with
`{ "format": "csv", "since": "<ISO time>" }` (both optional) writes the same
rows into the engine's storage — your S3 / R2 / MinIO bucket with
`STORAGE_DRIVER=s3` — as
`tenants/<tenantId>/exports/<dataset>/<runAt>/part-00000.<format>`, one file
per 10 000 rows. The response lists the run's `prefix`, its files and
`runAt`; point a Snowflake stage, Redshift `COPY` or BigQuery transfer at the
prefix, and send `runAt` as `since` next time. `"format": "parquet"` writes
uncompressed Parquet parts (strings as UTF8, integers as INT64, numbers as
DOUBLE, timestamps as UTC milliseconds), which BigQuery, Snowflake, Redshift
Spectrum and DuckDB load with their schema.

```bash
curl -X POST -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"format":"csv","since":"2026-11-20T00:00:00Z"}' "$ENGINE/api/v1/exports/attempts/push"
```

---

## Architecture

```
src/
├── parser/       imsmanifest.xml + ZIP extraction              [done]
├── runtime/      SCORM 1.2 + 2004 CMI model + session          [done]
├── tracking/     Attempt + progress persistence                [done]
├── xapi/         Built-in LRS (statements, documents, lookups) [done]
├── cmi5/         cmi5 course structure, launch, statement rules [done]
├── events/       Event bus: memory + Redis Streams transports  [done]
├── webhooks/     Endpoints, signing, delivery + retry worker   [done]
├── certificates/ Completion certificates + PDF writer          [done]
├── plugins/      Plugin host + built-in analytics plugin       [done]
├── ai/           BYO-AI insights, key vault, PII redaction     [done]
├── storage/      Storage adapters: local disk, S3 / R2 / MinIO [done]
├── analytics/    Analytics + reporting                         [done]
├── http/         Fastify routes + runtime bridge               [done]
├── auth/         API keys + attempt JWTs                       [done]
├── services/     Course / attempt / runtime services           [done]
├── db/           Prisma client                                 [done]
└── server.ts     Entrypoint
```

Database: PostgreSQL (production) or SQLite (dev). ORM: Prisma. Schema in [`prisma/schema.prisma`](prisma/schema.prisma).

---

## Configuration

`.env` (see [`.env.example`](.env.example) for the full list):

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | Postgres / SQLite connection string |
| `STORAGE_DRIVER` | `local`, `s3` |
| `STORAGE_LOCAL_DIR` | Disk path for local driver |
| `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Required for the `s3` driver (`S3_REGION=auto` for R2) |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Point the `s3` driver at R2 / MinIO / another S3-compatible store; MinIO needs path style |
| `S3_SESSION_TOKEN` | Only for temporary (STS) credentials |
| `STORAGE_PREFIX` | Optional namespace for every stored key (tenant files sit under `tenants/<id>/` beneath it) |
| `RATE_LIMIT_MAX` | Authenticated requests each tenant may make per window; `0` disables (default 0) |
| `RATE_LIMIT_WINDOW_SECONDS` | Rate-limit window length (default 60) |
| `JWT_SECRET` | Signing secret for runtime tokens |
| `JWT_ATTEMPT_TTL_SECONDS` | Lifetime of an attempt-scoped player token |
| `SCORM_VALIDATION_MODE` | `lenient` (default) or `strict` CMI write validation |
| `XAPI_AUTHORITY_HOMEPAGE` | Home page of the `authority` the LRS stamps on statements |
| `XAPI_REQUIRE_PRECONDITIONS` | Require `If-Match` / `If-None-Match` on State API writes |
| `WEBHOOK_MAX_ATTEMPTS` | Attempts before a delivery is dead-lettered (default 8) |
| `WEBHOOK_RETRY_BASE_SECONDS` | First retry delay; doubles each attempt, capped at 6 h (default 30) |
| `WEBHOOK_TIMEOUT_MS` | Per-attempt request timeout (default 10000) |
| `WEBHOOK_WORKER_INTERVAL_MS` | Retry poll interval; `0` disables the poller (default 5000) |
| `WEBHOOK_ALLOW_PRIVATE_URLS` | Allow endpoints on localhost / private networks (default false) |
| `EVENT_BUS_DRIVER` | `memory` (default) or `redis` — needed once several engine instances share a database |
| `REDIS_URL` | `redis://[user:pass@]host:port[/db]` or `rediss://…`; required for the `redis` event bus |
| `EVENT_BUS_STREAM`, `EVENT_BUS_GROUP` | Redis stream key and consumer group (default `scormflow:events` / `scormflow`) |
| `EVENT_BUS_MAX_LENGTH` | Approximate cap on the Redis stream (default 100000) |
| `EVENT_STREAM_HEARTBEAT_SECONDS` | Keep-alive interval on `/events/stream` (default 15) |
| `PLUGINS` | Built-in plugins to install, comma-separated (`analytics`); ignored when `buildApp` gets a `plugins` list |
| `CERTIFICATES_ENABLED` | Issue PDF certificates on completion (default true) |
| `CERTIFICATE_ISSUER` | Organization printed as the issuer (default `ScormFlow`) |
| `CERTIFICATE_VERIFY_BASE_URL` | Public verification page; `<base>/<serial>` is printed on each certificate |
| `CERTIFICATE_ACCENT_COLOR` | `#rrggbb` for the certificate frame and heading (default `#1f4e79`) |
| `AI_MASTER_KEY` | 32-byte key (hex or base64) that encrypts tenants' AI provider keys; unset turns `/ai` off |
| `AI_ALLOW_PRIVATE_URLS` | Allow AI provider URLs on localhost / private networks, e.g. Ollama (default false) |
| `AI_TIMEOUT_MS` | Per-call timeout for AI providers (default 60000) |
| `AI_MAX_OUTPUT_TOKENS` | Longest answer requested from a model (default 1024) |
| `REPLAY_CAPTURE_ENABLED` | Accept players' session-replay capture events (default true); commit-based timelines work either way |
| `REPLAY_MAX_EVENTS_PER_ATTEMPT` | Capture events stored per attempt; later ones are dropped (default 5000) |

---

## Roadmap

Checkboxes reflect the actual state of `main`.

### Phase 1 — MVP (foundation)
- [x] Repo init, TypeScript strict mode, Fastify app skeleton
- [x] Prisma schema (Tenant, ApiKey, Course, Sco, Learner, Attempt, Interaction, Objective, CommitLog; xAPI, cmi5 + webhook tables)
- [x] Pluggable `StorageAdapter` interface + local disk driver
- [x] SCORM ZIP extraction (yauzl)
- [x] `imsmanifest.xml` parser (fast-xml-parser)
- [x] SCORM 1.2 / 2004 version detection
- [x] Course ingestion service (upload → extract → parse → persist)
- [x] Course management routes (upload, list, get, delete)
- [x] Package validation endpoint (`POST /courses/validate`)
- [x] Package validation engine: launch / resource files, identifier integrity, runtime API + CMI version checks, accessibility, asset size and format; `scormflow validate` CLI (SCORM + cmi5)
- [x] API key auth + tenant scoping (`requireApiKey` preHandler)
- [x] OpenAPI 3.1 spec as source of truth
- [x] Dockerfile + docker-compose (engine + Postgres)
- [x] S3 / R2 / MinIO storage driver (dependency-free SigV4, multipart uploads)
- [x] Readiness probe that checks the database and storage
- [x] JWT issuance for runtime / player tokens (`POST /auth/attempt-token`)
- [x] Attempt lifecycle routes (start/resume, read-back, terminate-on-commit)
- [x] CMI data model + value validation (SCORM 1.2)
- [x] CMI data model + value validation (SCORM 2004)
- [x] Runtime API routes (batched commit + runtime rehydration)
- [x] Resume support (suspend_data, lesson_location persistence; exit=suspend keeps the attempt open across sessions)
- [x] Basic analytics endpoints (course / learner / overview)
- [x] Standalone iframe player route (`GET /play/:attemptId`)
- [x] Drop-in runtime bridge (`GET /runtime.js`)
- [x] Multi-tenant rate limiting + isolated storage prefixes
- [x] End-to-end test: upload → launch → track → resume → complete

### Phase 2 — Strong differentiators
- [x] xAPI 1.0.3 Statement API (store, query, void, paging)
- [x] xAPI 1.0.3 State API (documents, merge, ETag preconditions)
- [x] xAPI 1.0.3 Activity Profile + Agent Profile APIs
- [x] xAPI 1.0.3 Activity + Agent (Person) lookups
- [x] xAPI attachments (multipart statement upload, `attachments=true` retrieval, JWS signature checks)
- [x] Built-in LRS, tenant-scoped and queryable
- [x] cmi5 course structure import (`cmi5.xml`, ZIP or structure-only)
- [x] cmi5 launch + registration management (LaunchData, one-time fetch URL, session tokens)
- [x] cmi5 session lifecycle (initialized → completed / passed / failed / terminated / abandoned)
- [x] cmi5 statement rules enforced by the LRS; moveOn evaluation, waive, course `satisfied`
- [x] cmi5 block-level `satisfied` statements and `cmi5LearnerPreferences` agent profile
- [x] Webhook system (signed payloads, retries, dead-letter, delivery log)
- [x] Webhook events for xAPI statements and SCORM objectives (`objective.mastered`)
- [x] Offline sync queue + reconciliation (`POST /attempts/:id/sync`, idempotent `seq` replay, conflict reporting)
- [x] Certificate engine (PDF generation on completion, public verification, revocation)
- [x] Event bus (in-process or Redis Streams; consumer-group work delivery, retries, dead-letter stream)
- [x] Live event stream (`GET /events/stream`, Server-Sent Events)
- [x] Plugin system (`plugins: [analyticsPlugin(), …]`, routes under `/plugins/:name`, `PLUGINS` env for built-ins)
- [ ] `certificatePlugin()` — certificates are still built in, toggled by `CERTIFICATES_ENABLED`
- [x] Course hierarchy: Topic → Chapter → Lesson authoring with ordering and access tiers
- [x] Entitlements + paid-lesson gating (`403 locked`, learner outline)
- [x] Chapter quizzes and final exams, graded by the engine (`exam.passed` / `exam.failed` / `quiz.failed`)
- [x] Topic completion (lessons + exams), `lesson/chapter/topic.completed` and the topic certificate
- [x] Exams delivered as their own SCORM package
- [x] SCORM dispatch of a lesson to external LMSs (thin package, keyed launches, revoke / rotate / limits)
- [x] Dispatch groups and per-portal roll-up analytics (users, avg completion, certificates)
- [x] Dispatch of a topic (one SCO per lesson)
- [x] Dispatch groups for topics
- [x] Dispatch groups for chapters
- [x] Dispatch packages with the content embedded (`?embed=1`)

### Phase 3 — Category-defining
- [x] AI analytics layer with BYO provider + key (OpenAI / Anthropic / Gemini / Mistral / Ollama / OpenAI-compatible)
- [x] AI providers, phase 2: Groq, Together, Azure OpenAI, AWS Bedrock (API key or SigV4), custom HTTP endpoint
- [x] PII redaction pass for AI prompts
- [x] AI key encryption at rest, per-feature configs, monthly token caps + alerts, kill-switch, call audit log
- [x] Session replay (event timeline from commits + opt-in capture, course heatmaps, engagement scoring)
- [x] Git-style course versioning (releases, changelog, metadata/SCO/asset diffs, rollback, pinned attempts)
- [ ] Universal Learning Content Gateway (SCORM / xAPI / cmi5 / H5P / HTML / video / PDF)
- [ ] Compliance dashboards (audit log, attestation, certification expiry)
- [x] Learning data warehouse export (BigQuery / Snowflake / Redshift / S3 Parquet) — incremental NDJSON / CSV pull export (attempts, interactions, certificates, xAPI statements) and push to S3 as NDJSON / CSV / Parquet part files

---

## Development

```bash
pnpm install                # or npm install
pnpm db:push                # sync prisma/schema.prisma to DATABASE_URL (+ regenerate client)
pnpm dev                    # tsx watch
pnpm test                   # vitest
pnpm openapi:lint           # validate OpenAPI spec
pnpm build                  # tsc → dist/
```

Requires Node ≥ 20.

### Database schema

The engine is not deployed anywhere yet, so there are no migration files:
`prisma/schema.prisma` is the source of truth and every schema change (such as
the `Certificate` or `CourseVersion` tables) reaches your database with:

```bash
npm run db:push             # = prisma db push: create/alter tables to match the schema, regenerate the client
```

`db push` may drop data when a change is destructive (it asks first), so it is
for development databases only. Before the first real deployment, switch to
migrations once:

```bash
npm run db:migrate:init     # = prisma migrate dev --name init: writes prisma/migrations/<ts>_init
npm run db:migrate          # later schema changes: prisma migrate dev --name <change>
npm run db:migrate:deploy   # on the server / in CI: apply pending migrations
```

Commit `prisma/migrations/` from then on; it ships in the npm package and CI
already runs `prisma migrate deploy` against it.

---

## Contributing

Issues and PRs welcome. Before opening a PR:
- Run `pnpm typecheck && pnpm test && pnpm openapi:lint`.
- Match the existing style (Biome / ESLint settings in repo).
- For new endpoints, update [`openapi/openapi.yaml`](openapi/openapi.yaml) — it's the contract the client repo depends on.

---

## Security

See [SECURITY.md](SECURITY.md) for vulnerability disclosure.

## License

MIT — see [LICENSE](LICENSE).

## Related repos

- [`scorm-engine-client`](https://github.com/scormflow/scorm-engine-client) — TypeScript SDK, iframe player, and React components.
- [`scorm-engine-demo`](https://github.com/scormflow/scorm-engine-demo) — reference LMS built on both repos (planned).
