# Lens, Scoring, and Access Implementation Notes

This document lists every module, database change, endpoint, setting, permission, and open point added for Lens, Trajectory sessions, TwinWorks rehearsal, Project O stubs, and role-based access control.

## 1. New NestJS Modules

- `SettingsModule` (`src/settings/`): Stores and validates runtime settings in the `settings` table. Exposes URF_ADMIN endpoints to read and update settings.
- `ScoringModule` (`src/scoring/`): Holds the pure evidence-step maths (`evidence-step.ts`), canonical intelligence and physical mappings (`src/constants/`), and the transactional recompute service (`ScoringRecomputeService`).
- `LensModule` (`src/lens/`): Seeds the 64 Lens statements into `assessments` and `activities`, serves active questions, and returns Lens reports and strength-based results.
- `TrajectoryModule` (`src/trajectory/`): Pure TypeScript port of the URF Trajectory reference model.
- `SessionsModule` (`src/trajectory/sessions/`): Records session observations as evidence rows into shared visits and intelligence scores, maps rehearsal outcomes, and generates fairness reports.
- `TwinWorksModule` (`src/twinworks/`): Seeds 33 roles, 7 supports, and draft physical minimums. Computes intelligence match and non-excluding physical readiness checks.
- `ProjectOModule` (`src/project-o/`): Provides stub implementations of `IdentityService` and `ConsentService` plus the sample-student write guard (`ProjectOStubGuardService`).
- `AccessModule` (`src/access/`): Global module providing data-driven `role_permissions`, `link_type_permissions`, `@RequirePermission`, `PermissionsGuard`, and URF_ADMIN link management over `relationships`.
- `OverridesModule` (`src/overrides/`): Manages score override requests, single-admin raises, two-admin lowers, rejections, and audit trails.
- `PlanModule` (`src/plan/`): Serves the read-only living plan per student with role-appropriate redaction.

## 2. Database Tables and Columns

All schema changes live in TypeORM migrations under `src/migrations/` starting at timestamp `1768500600000`.

### New Tables

1. `settings` (`1768500600000`, seeded in `1768500601000`):
   - `key` (varchar 128, PK), `value` (jsonb), `updatedAt` (timestamp), `updatedBy` (uuid, nullable), `effectiveFrom` (timestamp).
2. `visits` (`1768500602000`, extended in `1768500604000`):
   - `id` (uuid, PK), `personId` (uuid, FK -> `person`), `assessmentId` (uuid, nullable, FK -> `assessments`), `source` (varchar 32: `LENS | SESSION | REHEARSAL | IMPORT`), `visitDate` (timestamptz), `openedAt` (timestamptz), `closedAt` (timestamptz, nullable), `scoreAtVisitStart` (jsonb), `instrumentVersion` (integer, nullable), `respondentRoles` (jsonb, nullable), `observerId` (uuid, nullable), `sessionCode` (varchar 32, nullable), `sessionRole` (varchar 128, nullable), `idStub` (boolean), `consentStub` (boolean), `createdAt`, `updatedAt`, `deletedAt`.
3. `roles` (`1768500605000`, extended in `1768500610000`):
   - `id` (varchar 32, PK), `name`, `family`, `stream`, `demand` (jsonb), `physicalMinimums` (jsonb), `colourVisionCheck` (boolean, default false), `source`, `tagging`, `legalConditions` (jsonb), `createdAt`, `updatedAt`.
4. `supports` (`1768500605000`):
   - `id` (varchar 64, PK), `label`, `what` (text), `helps` (jsonb), `physicalHelps` (jsonb), `source`, `createdAt`, `updatedAt`.
5. `role_permissions` (`1768500607000`):
   - `id` (uuid, PK), `role` (varchar 32), `action` (varchar 64), `scope` (varchar 32), `createdAt`, `updatedAt`. Unique on `(role, action)`. Seeded idempotently with 66 rows (`FACILITATOR` rows added by `1768500612000`).
6. `link_type_permissions` (`1768500607000`):
   - `id` (uuid, PK), `linkType` (varchar 64), `action` (varchar 64), `active` (boolean), `createdAt`, `updatedAt`. Unique on `(linkType, action)`. Seeded idempotently with active rows for `TEACHER_STUDENT` and `PARENT_CHILD`.
7. `override_requests` (`1768500608000`):
   - `id` (uuid, PK), `personId` (uuid, FK -> `person`), `intelligence` (varchar 32), `currentValue` (numeric 6,2), `requestedValue` (numeric 6,2), `reason` (text), `requestedBy` (uuid, FK -> `person`), `requestedAt` (timestamptz), `status` (varchar 32: `PENDING | APPLIED | CONFIRM_NEEDED | REJECTED`), `appliedBy` (uuid, nullable), `appliedAt` (timestamptz, nullable), `confirmedBy` (uuid, nullable), `confirmedAt` (timestamptz, nullable), `rejectedBy` (uuid, nullable), `rejectedReason` (text, nullable), `responseId` (uuid, nullable, FK -> `responses`), `createdAt`, `updatedAt`.

### Columns Added to Existing Tables

- `assessments` (`1768500603000`): `code` (unique varchar 64), `activeVersion` (integer).
- `activities` (`1768500603000`): `itemKey` (varchar 128), `version` (integer, default 1), `isActive` (boolean, default true), `intelligence` (varchar 32), `assessmentKind` (varchar 32), `roleWeights` (jsonb), `contentHash` (varchar 64).
- `responses` (`1768500603000`, `1768500606000`): `activityId` made nullable for override/session/import rows; added `visitId` (FK -> `visits`), `respondentRole` (varchar 32), `target` (smallint), `strength` (numeric 4,3), `source` (varchar 32), `profileHidden` (boolean), `observerId` (uuid), `imported` (boolean), `idStub` (boolean), `consentStub` (boolean), `setValue` (numeric 6,2), `kind` (varchar 16: `ANSWER | OVERRIDE`), `answerCode` (smallint), `activityVersion` (integer). Undoing `1768500603000` keeps rows without an activity, and then leaves `activityId` nullable.
- `intelligence` (`1768500603000`): `meta` (jsonb storing `clearCount12m`, `lastEvidenceAt`, `band`, `reCheckDue` per intelligence).
- `physical` (`1768500603000`): `meta` (jsonb). `data` holds the scores of `LEGACY_SUM` only; the `EVIDENCE_STEP` score is `meta.<attribute>.score`.
- `person` (`1768500604000`, `1768500606000`, `1768500607000`): `gender` (varchar 32), `shade` (varchar 64), `metadata` (jsonb). Legacy `role` values are migrated (`user` -> `STUDENT`, `educator`/`facilitator` -> `TEACHER`, `admin` -> `URF_ADMIN`), and default is set to `STUDENT`.
- `relationships` (`1768500607000`): Reused for `TEACHER_STUDENT` and `PARENT_CHILD` links; added composite index `IDX_relationships_person_related_type`.

## 3. Endpoints (all under `/api/v1`)

### Lens

- `GET /lens/questions`: Returns active Lens statements for the current `activeVersion`. Authenticated users.
- `GET /lens/:personId/report`: Returns full Lens report. Requires `lens.read` (`URF_ADMIN` all, `TEACHER` and `FACILITATOR` own students, `PARENT` own child, `STUDENT` self). `PARENT` and `STUDENT` get no numbers or answer counts. Enforces all-64 completion (`422`) when `scoring.model = LEGACY_SUM` and `lens.requireAll64 = true`. Only answers of the scoring method that is on count as answered; no answers are deleted. Under `LEGACY_SUM`, scores and bands left by the new scoring are not shown.
- `GET /lens/:personId/results`: Returns per-intelligence `{ band, bandLabel, guidance, top3, reCheckDue }`. Requires `lens.read`. `URF_ADMIN`, `TEACHER` and `FACILITATOR` also get `score`, `views` and `viewsDiffer` (see section 6a). `PARENT` and `STUDENT` get the band only. Under `EVIDENCE_STEP`, `UNDER_RESEARCH` rows never expose a number to non-admins.
- `GET /lens/:personId/physical`: Returns `{ attribute, band, bandLabel, guidance, reCheckDue }` for `vision`, `hearing` and `movement`, with the Lens band limits (`scoring.bands`). Requires `lens.read`, so `EMPLOYER` gets `403`. `URF_ADMIN` gets all seven attributes. `URF_ADMIN`, `TEACHER` and `FACILITATOR` also get `score`; for `PARENT` and `STUDENT` the key is left out. Under `LEGACY_SUM` every band is `UNDER_RESEARCH`, because the old sums do not count clear answers. Under `EVIDENCE_STEP` the clear answers are counted from the stored answers at each request, so a band ends when its answers are older than 12 months. An attribute with only an old sum shows the start score. Each method keeps its own stored number, so a return to `LEGACY_SUM` shows the old sum again (section 7a).

### Living Plan

- `GET /plan/:personId`: Read-only living plan. Requires `plan.read` (`URF_ADMIN` all, `TEACHER` and `FACILITATOR` own students, `PARENT` own child). Intelligence rows are the same as in `/lens/:personId/results`, so `PARENT` gets no numbers. Physical rows carry the same bands as `/lens/:personId/physical`. `TEACHER` and `FACILITATOR` get the value for `vision`, `hearing` and `movement` only, `PARENT` never. A physical area has `status: AVAILABLE` only when it also has enough clear answers for a band; under `LEGACY_SUM`, which has no bands, a stored value is enough.

### Responses

- `POST /responses/submit-answer`: Submits an answer. Requires `lens.submit` (`URF_ADMIN` all, `TEACHER` and `FACILITATOR` own students, `PARENT` own child, `STUDENT` self only). Server derives `observerId` (`user.id`; admin delegation audited) and `respondentRole` (`STUDENT`, `TEACHER`, `PARENT`). Only `URF_ADMIN`, `TEACHER` and `FACILITATOR` may set `profileHidden`. Non-admins who answer about someone else get an acknowledgement without scores, under both models. So do non-admins who answer a physical question about themselves. A statement that is retired, replaced or not yet active gets `400`, under both models.
  - Optional body field `scoringModel: 'EVIDENCE_STEP'`, sent by the Lens page: stores the answer and its visit for the new scoring while `scoring.model` is still `LEGACY_SUM`. The old scores do not change and the reply has `scoresUpdated: false`. The answer counts after the switch and the recompute in section 7.
- `GET /responses`, `GET /responses/person/:personId`, `GET /responses/person/:personId/stats`: Require `score.history.read` (`URF_ADMIN`) or self (`personId === user.id`).
- `GET /responses/my-responses`, `GET /responses/my-stats`: Scoped to authenticated user id. Non-admins get only the answers they gave themselves, under both models: no answers by others, session notes or reasons for score changes. Under `EVIDENCE_STEP` the score fields are left out too. The routes above that allow self follow the same rule. `my-responses?personId=` returns the answers the caller gave about that person, without scores, and requires `lens.submit` for them. With `scoringModel=EVIDENCE_STEP` it returns the caller's own Lens answers, also while `LEGACY_SUM` is on; the Lens page uses this.
- `GET /persons/my-children`: Students linked to the caller (`PARENT_CHILD` for `PARENT`, else `TEACHER_STUDENT` and the old `educator` type). `hasAccess` is false when the only link is an old `educator` one, which grants no access.
- `POST /responses`, `GET /responses/:id`, `GET /responses/activity/:activityId`: `URF_ADMIN` only.

### Scoring and Settings

- `POST /scoring/recompute/:personId`: Recomputes one person from full event history inside a locked transaction. `URF_ADMIN` only (`settings.edit`).
- `POST /scoring/recompute-all`: Recomputes all persons. `URF_ADMIN` only (`settings.edit`). Both recompute routes return `409` and change nothing while `scoring.model` is `LEGACY_SUM`. If one person fails, the others are still recomputed; the reply then lists that person in `failedPersonIds`.
- `GET /settings`, `PATCH /settings/:key`: Reads or updates validated settings. `URF_ADMIN` only (`settings.edit`). Each server keeps a setting for at most 5 seconds, so a change reaches the other servers within that time.

### Sessions and Fairness

- `POST /sessions/observations`: Records a Trajectory session observation. Requires `session.observe` (`URF_ADMIN` all, `TEACHER` own students). Server sets `observerId = user.id` (admin delegation audited). A future `sessionDate` gets `400`. A session recorded on its own day counts from the time it was recorded, so it comes after a change by hand made earlier that day; one recorded later counts from midnight UTC of its day. Non-admins receive an acknowledgement only with no student score record.
- `GET /sessions/fairness`: Mean observer score per intelligence grouped by shade and gender, flagging groups with fewer than 5 students. `URF_ADMIN` only (`fairness.read`).

### TwinWorks

- `GET /twinworks/roles`, `GET /twinworks/supports`: Lists seeded roles and supports. Role minimums come from the setting `twinworks.physicalMinimums`, not from the seeded `roles.physicalMinimums` column. Authenticated users.
- `POST /twinworks/rehearse` and `GET /twinworks/:personId/rehearsal`: Runs placement rehearsal and physical minimums check. Requires `rehearsal.read` (`URF_ADMIN` all, `TEACHER` and `FACILITATOR` own students, `EMPLOYER` only when `ConsentService.check(..., SHOWING_TO_EMPLOYERS)` allows). Uses confirmed score values of the scoring method that is on only. Under `EVIDENCE_STEP` a physical score with too few clear answers for a band counts as missing (`UNDER_RESEARCH`). The rehearsal is refused with `422` when any of the eight intelligences is `UNDER_RESEARCH` in the Lens results, also when a score was set by hand. The message is the same for everyone and does not say which one. `EMPLOYER` gets the overall match, but no intelligence lines and no physical values, gaps, supports or hearing reasons. `legalConditions` lists the legal conditions of the role (R10, R17) as workplace actions, with the text from `TwinWorks_Seed.json`; they never change the match. When one physical gap is left and another score is missing, `physicalReading` is `WORKPLACE_CHANGE_NEEDED`, like `readingText`.

### Overrides

- `POST /overrides`: Creates a `PENDING` override request (reason required). Requires `override.request` (`URF_ADMIN` all, `TEACHER` own students). Never changes scores directly. Under `EVIDENCE_STEP`, `currentValue` is returned to `URF_ADMIN` only.
- `GET /overrides/person/:personId`: Lists override requests for a student. Requires `override.request`.
- `POST /overrides/:id/apply`: `URF_ADMIN` only. Body `{ password }`: the admin's own password, wrong password returns `403`. Raises immediately move to `APPLIED`, write a `responses` row with `kind = OVERRIDE` and `setValue`, and recompute. Under `LEGACY_SUM` the change is written under the lowercase score name, where old answers go on from it, and under the uppercase name if that exists. Lowers move to `CONFIRM_NEEDED` without touching scores. Raise or lower is decided from the score at that moment, which is saved as `currentValue`. Double-apply returns `409`.
- `POST /overrides/:id/confirm`: `URF_ADMIN` only (`override.apply.lower`). Needs `{ password }` like `apply`. Must be a different `URF_ADMIN` than `appliedBy` (same admin returns `403`). Reads the current score again, writes the `OVERRIDE` row, recomputes, and sets `APPLIED`. Double-confirm returns `409`.
- `POST /overrides/:id/reject`: `URF_ADMIN` only. Rejects `PENDING` or `CONFIRM_NEEDED` requests without changing scores.

### Access Links and Permissions

- `POST /access/links`, `DELETE /access/links`, `DELETE /access/links/:id`, `GET /access/links`: Manage active `TEACHER_STUDENT` and `PARENT_CHILD` links in `relationships`. `URF_ADMIN` only (`settings.edit`). A parent link must go from a `PARENT` to a `STUDENT`, a teacher link from a `TEACHER` or `FACILITATOR` to a `STUDENT`; anything else gets `400`.
- `GET /access/permissions`, `PATCH /access/link-type-permissions`: Inspect matrix and toggle data-driven link-type permissions. `URF_ADMIN` only (`settings.edit`).

### Hardened Upstream Endpoints

- `GET /persons`, `POST /persons`, `PUT /persons/:personId`, `DELETE /persons/:personId`: `URF_ADMIN` only (`settings.edit`). `POST` needs `username` and `password` and creates a `STUDENT`. Admins cannot delete their own account.
- `PUT /persons/:personId/role`: Body `{ role }`, one of the six roles. `URF_ADMIN` only, whatever `role_permissions` says. Admins cannot change their own role. Use it to set accounts back to `FACILITATOR` after `1768500607000` turned them into `TEACHER`; that migration keeps no record of the old role.
- `GET /v1/lens/instruments/:code` and `/v1/lens/assessments/*`: the earlier ZERO_FLOOR_V1 questionnaire. Starting one needs `lens.submit` for the student; afterwards only the person who started it or a `URF_ADMIN` can open it. Parents and students get bands only. Answers stay in `lens_assessments` and do not feed the shared scores. The web app no longer starts these records; it only reads the translated statements.
- `GET /persons/:personId`: Requires `plan.read` or self.
- `GET /activities/intelligences/:personId`: Requires `score.history.read` or self. Returns the eight scores of the scoring method that is on, never those of both. Under `EVIDENCE_STEP` it returns `403` to non-admins, also for their own record.
- `GET /activities/physical`, `GET /activities/physical/:personId`: `URF_ADMIN` only, under both models. Returns the scores of the scoring method that is on. Everyone else uses `GET /lens/:personId/physical`.
- `POST/PATCH/DELETE /activities/entity` and `POST/PATCH/DELETE /assessments`: `URF_ADMIN` only (`settings.edit`).

## 4. Settings Keys

| Key                             | Default                                                 | Valid Range / Values                                                                      |
| ------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `scoring.model`                 | `LEGACY_SUM`                                            | `LEGACY_SUM`, `EVIDENCE_STEP`                                                             |
| `scoring.stepRate`              | `0.10`                                                  | `0.01` to `0.5`                                                                           |
| `scoring.start`                 | `50`                                                    | from `scoring.floor` to `scoring.cap`                                                     |
| `scoring.cap`                   | `95`                                                    | `0` to `100` (must be > floor)                                                            |
| `scoring.floor`                 | `5`                                                     | `0` to `100` (must be < cap)                                                              |
| `scoring.partialStrength`       | `0.5`                                                   | `(0, 1]` (observer score 2)                                                               |
| `scoring.lensPartialStrength`   | `0.75`                                                  | `(0, 1]` (Lens answer codes 2 and 4; migration `1768500611000`)                           |
| `scoring.profileSeenMultiplier` | `0.5`                                                   | `[0, 1]`                                                                                  |
| `scoring.zeroScoreStrength`     | `0.5`                                                   | `[0, 1]`                                                                                  |
| `scoring.minClearForBand`       | `5`                                                     | integer >= 0                                                                              |
| `scoring.clearWindowDays`       | `365`                                                   | integer >= 1                                                                              |
| `scoring.recheckAfterDays`      | `182`                                                   | integer >= 1                                                                              |
| `scoring.bands`                 | `{ GREEN: 70, YELLOW: 50, LIGHT_RED: 30 }`              | `GREEN > YELLOW > LIGHT_RED` in `[0, 100]`                                                |
| `scoring.respondentWeight`      | `{ TEACHER: 1, PARENT: 1, FACILITATOR: 1, STUDENT: 1 }` | each `[0.1, 2]` (all 4 roles required; `stepRate * max <= 1`; migration `1768500609000`)  |
| `lens.requireAll64`             | `true`                                                  | boolean (applies in `LEGACY_SUM` only)                                                    |
| `lens.viewDifferenceLimit`      | `30`                                                    | `(0, 100]`; two views this far apart set `viewsDiffer`                                    |
| `access.facilitatorAsTeacher`   | `false`                                                 | boolean; `true` makes a `FACILITATOR` act as `TEACHER`, which adds `override.request`     |
| `twinworks.physicalMinimums`    | groups in `physical_minimums_draft.json`                | per group `{ roles, minimums }`; `vision` and `movement` only, `[0, 100]`, each role once |

## 5. Permissions Matrix

Stored in `role_permissions` (default deny on missing row, unknown role, or `NONE`):

| Action                 | URF_ADMIN | TEACHER        | FACILITATOR    | PARENT      | STUDENT | EMPLOYER         |
| ---------------------- | --------- | -------------- | -------------- | ----------- | ------- | ---------------- |
| `lens.submit`          | `ALL`     | `OWN_STUDENTS` | `OWN_STUDENTS` | `OWN_CHILD` | `SELF`  | `NONE`           |
| `session.observe`      | `ALL`     | `OWN_STUDENTS` | `OWN_STUDENTS` | `NONE`      | `NONE`  | `NONE`           |
| `lens.read`            | `ALL`     | `OWN_STUDENTS` | `OWN_STUDENTS` | `OWN_CHILD` | `SELF`  | `NONE`           |
| `plan.read`            | `ALL`     | `OWN_STUDENTS` | `OWN_STUDENTS` | `OWN_CHILD` | `NONE`  | `NONE`           |
| `score.history.read`   | `ALL`     | `NONE`         | `NONE`         | `NONE`      | `NONE`  | `NONE`           |
| `override.request`     | `ALL`     | `OWN_STUDENTS` | `NONE`         | `NONE`      | `NONE`  | `NONE`           |
| `override.apply.raise` | `ALL`     | `NONE`         | `NONE`         | `NONE`      | `NONE`  | `NONE`           |
| `override.apply.lower` | `ALL`     | `NONE`         | `NONE`         | `NONE`      | `NONE`  | `NONE`           |
| `settings.edit`        | `ALL`     | `NONE`         | `NONE`         | `NONE`      | `NONE`  | `NONE`           |
| `rehearsal.read`       | `ALL`     | `OWN_STUDENTS` | `OWN_STUDENTS` | `NONE`      | `NONE`  | `CONSENT_SCOPED` |
| `fairness.read`        | `ALL`     | `NONE`         | `NONE`         | `NONE`      | `NONE`  | `NONE`           |

Active link-type grants in `link_type_permissions`:

- `TEACHER_STUDENT`: `lens.submit`, `session.observe`, `lens.read`, `plan.read`, `override.request`, `rehearsal.read`.
- `PARENT_CHILD`: `lens.submit`, `lens.read`, `plan.read`.
- `STUDENT_STUDENT`: grants nothing.

## 6. Data Flow (Answer to Intelligence Score)

1. Client submits an answer to `POST /api/v1/responses/submit-answer` (or a session observation to `POST /api/v1/sessions/observations`).
2. `JwtAuthGuard` authenticates the caller and `PermissionsGuard` resolves scope against `role_permissions`, `link_type_permissions`, and `relationships`.
3. `ProjectOStubGuardService` checks student ID format, consent scope, and the `ALLOW_STUBS_FOR_REAL_DATA` guard.
4. Under `EVIDENCE_STEP`, the service opens a database transaction and locks the person's `intelligence` (or `physical`) row with `SELECT ... FOR UPDATE`.
5. The service finds an open `visits` row for `(personId, assessmentId)` or opens a new visit capturing `scoreAtVisitStart`. Lens visits auto-close when all active statements are answered or after 24 hours of inactivity. Session visits group by `(personId, sessionDate, observerId)`.
6. The answer maps to an evidence event `(target, strength)` via `lensAnswerToEvent` or `observationToEvent` and is written to `responses` (`kind = ANSWER`).
7. The service computes the order-independent visit batch from `scoreAtVisitStart` (`applyBatch`) and updates `intelligence.data` and `intelligence.meta` (`clearCount12m`, `lastEvidenceAt`, `band`, `reCheckDue`). In one visit each person has one answer per statement: a changed answer replaces only their own. If an override, session or other visit changed the score since the visit opened, the score is replayed from all stored evidence instead.
8. Confirmed admin overrides insert a `responses` row with `kind = OVERRIDE` and `setValue`, then fold all visits and override resets in `(visitDate, visitId)` order via `ScoringRecomputeService`. Answers given after an override in the same visit are applied after it.

## 6a. Separate Views (`EVIDENCE_STEP` only)

`src/scoring/lens-views.ts` works these out from the stored answers on every read. Nothing extra is stored.

- A view is one person's Lens answers about one student, for one intelligence. It starts at `scoring.start` and uses only that person's answers. If two people of the same role answered, the one who answered last counts.
- Roles with a view: `TEACHER`, `PARENT`, `STUDENT`, and `FACILITATOR` when one has answered.
- `score` in results, report and living plan is the plain average of the views that have a band. It is a summary only. No view with a band means `UNDER_RESEARCH` and no average, unless the score was changed by hand: then `URF_ADMIN` sees the new number, still `UNDER_RESEARCH`. Bands come from the exact score, so 69.95 shows as 70.0 but is `YELLOW`.
- `viewsDiffer` is true when two views with a band are at least `lens.viewDifferenceLimit` apart.
- An applied override resets every view to the new value. `currentValue` on an override request is the shown average.
- Session notes do not change a view. They still change the stored running score, which TwinWorks reads.
- Check: teacher `[1,1,1,1,1,1,2,2]` = 77.3, parent 8 x code 4 = 26.8, average 52.1, flag on.

## 6b. Scoring Rules (`EVIDENCE_STEP`)

The code is in `src/scoring/evidence-step.ts`, the reference maths in `docs/scoring/scoring-model/evidence_step_model.py`, and the reference values in `src/scoring/evidence-step.spec.ts`. The numbers below are the defaults of the settings in section 4.

- **One answer:** `share = stepRate * strength`, then `score = score + share * (target - score)`, kept between `scoring.floor` and `scoring.cap`. From 50, "Completely agree" gives 55.
- **One visit:** all its answers count together, in any order. `alpha = 1 - product(1 - stepRate * strength)`, `target` is the average of the targets weighted by strength, and `score = start + alpha * (target - start)`, where `start` is the score at the start of the visit. Visits are applied in date order.
- **Lens answer codes:** 1 = target 100, strength 1; 2 = target 100, strength 0.75; 3 = no change; 4 = target 0, strength 0.75; 5 = target 0, strength 1.
- **Observer scores:** 3 = target 100, strength 1; 2 = target 100, strength 0.5; 1 = no change; 0 = target 0, strength 0.5 x the role weight, and no change when the role does not use that intelligence. An observer who had seen the profile counts half.
- **Rehearsal outcomes:** 1 counts as observer score 3, 0.5 as observer score 2, and 0 changes nothing.
- **Bands:** fewer than 5 clear answers (strength above 0) in 365 days is `UNDER_RESEARCH`. Otherwise 70 and up is `GREEN`, 50 `YELLOW`, 30 `LIGHT_RED`, and lower `RED`. `reCheckDue` is set after 182 days without evidence; scores do not fall with time.
- **Import of old totals:** one event with `target = 100 * points / max` and `alpha = 1 - (1 - stepRate)^n`, where `n` is the number of questions per intelligence.

## 7. Switching `scoring.model` to `EVIDENCE_STEP`

By default, `scoring.model` is `LEGACY_SUM` so all legacy endpoints behave unchanged. To enable `EVIDENCE_STEP`:

1. Run migrations and seeders (section 8).
2. As `URF_ADMIN`, call:

```bash
curl -X PATCH http://localhost:3001/api/v1/settings/scoring.model \
  -H "Authorization: Bearer <URF_ADMIN_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"value": "EVIDENCE_STEP"}'
```

3. Recompute existing profiles as `URF_ADMIN`:

```bash
curl -X POST http://localhost:3001/api/v1/scoring/recompute-all \
  -H "Authorization: Bearer <URF_ADMIN_JWT>"
```

Do not skip step 3: until it runs, profiles have no scores from the new method. Answers given under the old method stay stored but have no evidence strength, so the recompute leaves them out. Lens page answers sent with `scoringModel: 'EVIDENCE_STEP'` before the switch are counted.

### 7a. Switching back to `LEGACY_SUM`

Set `scoring.model` to `LEGACY_SUM` with the same `PATCH`. Nothing has to be recomputed: each method keeps its own scores, and every page and role reads only those of the method that is on.

- Intelligences: lowercase names are `LEGACY_SUM`, uppercase names `EVIDENCE_STEP`. Physical: `data` is `LEGACY_SUM`, `meta.<attribute>.score` is `EVIDENCE_STEP`.
- A score changed by hand while `EVIDENCE_STEP` is on belongs to that method. It is not shown under `LEGACY_SUM` and is back when `EVIDENCE_STEP` is on again. Physical scores cannot be changed by hand.
- `GET /responses/my-responses` also follows the method that is on, for `URF_ADMIN` too. The full history of both methods stays on `GET /responses/person/:personId` for `URF_ADMIN`.
- Before this fix, a recompute wrote the new physical score over the old one. Such a record has a `meta` entry without `score`. It is repaired from the saved old answers at the next recompute or the next answer. If the server is already back on `LEGACY_SUM`, switch to `EVIDENCE_STEP`, run `recompute-all` and switch back, because a recompute is refused under `LEGACY_SUM`.

## 8. Running Migrations and Seeders

All seeders are idempotent and safe to re-run.

```bash
pnpm migration:run
pnpm seed:lens
pnpm seed:twinworks
pnpm seed:access
```

## 9. Open Points and Decisions

1. **Physical and vision assessment keys and scale (Decided):** Keep the existing attributes (`vision`, `hearing`, `speech`, `intellectual`, `movement`, `smell`, `touch`) on a `0-100` scale as built. The word `mobility` in URF's material maps to `movement`.
2. **Hearing and colour vision supports (Done):** Both are workplace supports and checks, never hard blocks. Hearing `< 30` adds a required support line (`visual or vibrating alarm needed`) with safety-alarm reason text on every role, and produces no line when hearing is missing or `UNDER_RESEARCH`. Roles listed under `colourVisionCheckRoles` in `src/data/seed/physical_minimums_draft.json` (`R09`, `I02`, `I06`) add a non-blocking check line (`colour vision check needed`) regardless of whether vision data exists, without changing the intelligence match.
3. **School Administrator role (Decided):** Dropped for the first release. A school administrator is a `TEACHER` with `TEACHER_STUDENT` links.
4. **Student self-view (Decided):** `STUDENT` keeps `plan.read = NONE` until a child-friendly, no-numbers design exists. Students can read their own Lens bands (`lens.read = SELF`).
5. **Respondent weights (Decided):**
   - **Options considered:** (A) Equal defaults `{ TEACHER: 1, PARENT: 1, FACILITATOR: 1, STUDENT: 1 }` with admin calibration in `[0.1, 2.0]`; (B) Lower `STUDENT` default (0.5 or 0.7) while keeping adult roles at 1.0; (C) Unequal defaults across `TEACHER`, `PARENT`, and `FACILITATOR`; (D) Context-dependent adaptive weights.
   - **Decision:** Keep equal defaults `{ TEACHER: 1, PARENT: 1, FACILITATOR: 1, STUDENT: 1 }` in `scoring.respondentWeight`, editable by `URF_ADMIN` via `PATCH /api/v1/settings/scoring.respondentWeight` with each role validated in `[0.1, 2.0]` (all four roles required, `stepRate * max(weight) <= 1`), seeded idempotently by migration `1768500609000`.
   - **Reasons:** The reference values in the tests require `TEACHER = 1`, `PARENT = 1`, and `FACILITATOR = 1` (including mixed teacher+parent batches). Lowering `STUDENT` without pilot data introduces a strength-suppression trap around the neutral score of `50` (8 full-agree items at `0.5` reach only `66.8`, never `GREEN`, while 5 partial-disagree items drop to `41.3` `LIGHT_RED`) and discounts neurodivergent students who mask at school. Enforcing a `0.1` floor prevents any role from being muted to `0`, and `clearCount12m < 5` (`UNDER_RESEARCH`) remains untouched. Full event history lets URF calibrate weights after pilot data arrives and recompute cleanly.
6. **Seven or eight shades (Decided):** Seven shades is final, matching the seed files.
7. **Ability data from other sources (Note):** Not connected yet; the `intelligence` and `physical` tables are the place to connect it.
8. **Legacy `POST /persons/add-child` route (Removed):** Admins create people with `POST /persons` and link them with `/access/links`.
9. **Password hash exposure (Fixed):** `Person.password` now uses `@Column({ select: false })` so hashed passwords are excluded from queries by default, and `AuthService.login` opts in explicitly via `.addSelect('person.password')`.
10. **Project O stub guard (Decided):** `ALLOW_STUBS_FOR_REAL_DATA` stays `false` until real Project O identity and consent services are live.
11. **TwinWorks physical minimums (Editable):** `URF_ADMIN` edits `twinworks.physicalMinimums`; re-seeding roles does not overwrite it. `src/data/seed/physical_minimums_draft.json` values remain marked `draft: true` on rehearsal responses pending URF approval.
12. **Rehearsals with too few answers (Decided):** The match formula has no "not known yet" for an intelligence, so a rehearsal under `EVIDENCE_STEP` is refused until all eight have a band.
13. **Trajectory threshold re-check (Note):** Re-check `heldWithin = 0.4` and the 8-point flag threshold with simulated terms after `scoring.model` switches to `EVIDENCE_STEP`.
