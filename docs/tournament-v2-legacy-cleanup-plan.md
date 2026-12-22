# Tournament v2 legacy cleanup plan

## Status

Current state (2026-10-21): steps 1 to 4 are implemented, validated on TEST, and released to production. Step 4, the only destructive change so far, was validated on two restored production clones before its release (see step 4). Step 5 has not started; each of its items needs its own production evidence and, where listed under the product decisions below, a maintainer decision. The clean-installation run of the suites is deferred by maintainer decision (2026-10-21): installing the application from scratch is not an expected scenario in the short term, so restored production clones remain the validation target. Production is the reference schema: on the same day `schema.sql` was regenerated from a production clone (with migration `20261021_220000`, which gives scheduling slots their missing proposal foreign key) and a clean load of it matches production exactly. The paragraphs below are the dated history of the cleanup.

Originally (2026-09-08) this work was deferred until the tournament active at that time had finished, and this document recorded the investigation and the proposed sequence only.

Update (2026-10-10): the maintainer confirmed that no version 1 tournaments remain and authorized the code-only steps. Steps 2 and 3 are implemented and were merged into `prod` on 2026-10-11; step 1 is implemented, its validator gaps (audit findings 29, 30, and 32) were fixed on 2026-10-11, and its database-backed integration coverage was added on 2026-10-15 (the tournament lifecycle suite, `npm run verify:lifecycle`; see `TESTING.md`). Each step distinguishes implementation, local verification, TEST validation, and release; none of them implies a production release. Steps 4 and 5 (schema contraction and field consolidation) still require the read-only production audit, a tested restore, and explicit authorization; production commands remain outside this authorization.

Review (2026-10-17, Codex, `test` at `d87c17a1`): code inspection and `npm run verify` support the implemented cleanup, but validation remains incomplete. Audit finding 32 is reopened for malformed phase descriptions; finding 40 records configuration edits that can partially commit before format persistence rejects them. Finding 41 records missing rollback and legacy-relationship coverage, and finding 42 records the stale architecture description. No database-backed E2E suite, restore check, or TEST/production check was repeated. These observations do not authorize or establish readiness for steps 4 and 5.

Production audit (2026-10-20, read-only, run by the maintainer): the version 1 competition tables are absent; all five tournaments are version 2 with a phase graph (three finished, one in progress, one open for registration); `match_schedule_proposals` has no value in its version 1 columns (0 of 2 rows) and `matches.round_id` none (0 of 502); 17 of 650 replays carry version 1 ids, all of them completed, linked to their tournament and phase-engine game, and created between 2026-03-27 and 2026-06-02, so the ids point to rows removed in August. On this evidence the step 4 migration was written (`20261020_130000_drop_v1_relationship_columns.sql`); see step 4 for its validation state.

The cleanup must be delivered as several small releases. Destructive schema changes come only after the application no longer reads or writes the affected fields and production observations confirm that the compatibility paths are unused.

## Current boundary

The version 2 competition graph is stored in phases, groups, entries, rounds, series, and games. The root tournament, registration, team, ranked match, and replay models are shared infrastructure and remain in use.

The following version 1 competition tables were already removed by `backend/migrations/20260805_150000_remove_legacy_tournament_tables.sql` and are absent from the canonical schema:

- `tournament_rounds`
- `tournament_round_matches`
- `tournament_matches`
- `tournament_round_byes`

The following tables remain valid and are not part of the legacy competition removal:

- `tournaments`
- `tournament_participants`
- `tournament_teams`
- `matches`
- `replays`
- `tournament_unranked_factions`
- `tournament_unranked_maps`

The last two names describe their original purpose poorly, but the current application uses them as tournament asset allow lists in more than one mode. Renaming them is a separate refactor.

## Confirmed cleanup candidates

### Orphaned schema fields

No current application path was found reading or writing these version 1 relationship fields:

- `match_schedule_proposals.tournament_round_match_id`
- `match_schedule_proposals.tournament_match_id`
- `replays.tournament_round_match_id`
- `replays.tournament_match_id`
- `matches.round_id`

Their indexes go with them: `idx_round_match_id` and `idx_match_id` on `match_schedule_proposals`, and `idx_replay_trm_id` on `replays` (deployed databases also carry `fk_replays_tournament_match_id` there). The `idx_match_id` index of `replays` covers the live `match_id` link and must stay; the migration therefore drops columns, never index names.

`matches_faction_fix_backup_20260429` has no identified application consumer. Treat it as an independent backup-table cleanup so its retention decision and backup evidence are explicit.

### Backend compatibility code

Removed on 2026-10-10. The old `GET /:id/ranking` implementation, unreachable behind the compatibility layer, was deleted first. The `410 Gone` handlers for removed tournament, public match-feed, and scheduling routes followed, by maintainer decision (no client uses them); those paths now get the generic 404. No router defines a handler behind them, so their removal exposes no legacy-table query. The unused version 1 helpers were removed at the same time: the standings tiebreaker, team-member check, league-ranking, and tournament-snapshot functions of the statistics calculator, the version 1 `Tournament` and `TournamentParticipant` types, and the round-match and match parameters of series availability.

### Frontend compatibility code

Removed on 2026-10-09, after confirming that no version 1 tournaments remain: the version 1 API client methods, the round-match and single-match scheduling client paths, and the hidden version 1 tabs, state, actions, modals, and rendering branches of `TournamentDetail`. The page now always loads the phase format and renders only the participants, `TournamentCompetitionView`, and `TournamentOverallStandings` views. On 2026-10-10 `TournamentDetail` was split into panel components. `TournamentForm` still renders the version 1 round fields when no phase format is set; they go with the summary fields in step 5.

### Migration tooling and documentation

The obsolete PostgreSQL-style migration set in `backend/src/migrations/` was removed on 2026-10-10; the active runner reads `backend/migrations/`. The unused alternative runner `backend/src/scripts/migrate.ts` and the broken `migrate` package script were removed on 2026-10-08.

Do not delete the SQL history under `backend/migrations/`. Fresh installations and upgrades need the complete active migration chain, including the migration that removes the old competition tables.

The documentation was consolidated on 2026-10-08: `README.md` no longer describes version 1 tables, and `DB_SCHEMA.md` and `docs/tournament-phase-engine.md` were removed. Documentation follow-up (2026-10-17, audit finding 42): `ARCHITECTURE.md` (Tournaments) said the version 1 tables still existed for history. It now states that migration `20260805_150000` removed them and that only residual columns await contraction. This was a repository consistency fix, not a deployed-schema check.

## Fields that require a product decision

These fields are mixed with active version 2 behavior and are not safe first-pass deletions:

- `competition_model_version` still selects validation, compilation, API, event, and test paths in the backend. Since 2026-10-10 its schema default is version 2 and creation always stores a phase graph.
- `tournament_type`, `general_rounds`, `final_rounds`, format fields, `total_rounds`, and `current_round` still feed UI, API, notifications, or summaries even where the phase graph contains equivalent information.
- `auto_progress` is consumed by the compiler. `auto_advance_round` remains exposed through UI and API paths, and current writes keep the two concepts aligned.
- Participant and team aggregates such as tournament wins, losses, points, OMP, GWP, OGP, and current round have no identified version 2 writer. No frontend view reads them since the version 1 UI was removed on 2026-10-09.
- `tournament_ranking` no longer feeds entry seeding: since 2026-12-23 entries are seeded by ELO. The public participant list still reads it.
- `tournament_participants.status` appears to be a public compatibility field, while `participation_status` is authoritative. Confirm all API consumers before consolidating it.
- `tournament_teams.status` is actively used to select complete or active teams and must remain.
- `legacy_admin_decision` is still synthesized for converted series that have authoritative counters but no explicit organizer action. Converted historical data must be audited and normalized before this fallback can disappear.

## Preconditions

Cleanup begins only when all of these conditions are true:

1. The active tournament has completed and its final standings, progression, replays, schedules, and notifications have been checked.
2. A production backup exists and its restore procedure has been tested on an isolated database.
3. Every supported tournament has a complete version 2 phase graph and `competition_model_version = 2`.
4. No current client depends on version 1 endpoints or frontend routes.
5. Integration tests cover all supported formats and the full lifecycle from creation through completion.
6. Application code has stopped reading and writing each field before a migration drops it.
7. The production audit results and deployment decision are retained with the release evidence.

## Read-only production audit

Run these checks only after the tournament finishes and only with explicit authorization for production access.

Confirm that the old competition tables are absent:

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = DATABASE()
  AND table_name IN (
    'tournament_rounds',
    'tournament_round_matches',
    'tournament_matches',
    'tournament_round_byes'
  );
```

Inventory tournament engine versions and statuses:

```sql
SELECT competition_model_version, status, COUNT(*) AS tournament_count
FROM tournaments
GROUP BY competition_model_version, status
ORDER BY competition_model_version, status;
```

Find tournaments that are not version 2 or have no phase graph:

```sql
SELECT
  t.id,
  t.name,
  t.status,
  t.competition_model_version,
  COUNT(DISTINCT p.id) AS phase_count
FROM tournaments t
LEFT JOIN tournament_phases p ON p.tournament_id = t.id
GROUP BY t.id, t.name, t.status, t.competition_model_version
HAVING t.competition_model_version <> 2 OR COUNT(DISTINCT p.id) = 0
ORDER BY t.created_at;
```

Measure residual values in orphaned relationship fields:

```sql
SELECT
  COUNT(*) AS proposal_count,
  SUM(tournament_round_match_id IS NOT NULL) AS proposals_with_round_match,
  SUM(tournament_match_id IS NOT NULL) AS proposals_with_tournament_match
FROM match_schedule_proposals;

SELECT
  COUNT(*) AS replay_count,
  SUM(tournament_round_match_id IS NOT NULL) AS replays_with_round_match,
  SUM(tournament_match_id IS NOT NULL) AS replays_with_tournament_match
FROM replays;

SELECT
  COUNT(*) AS match_count,
  SUM(round_id IS NOT NULL) AS matches_with_round
FROM matches;
```

Before removing aggregate or administrative compatibility fields, add audit queries that compare them with `tournament_phase_standings`, series counters, played games, and explicit organizer actions. The queries must report mismatches rather than mutate data.

## Delivery sequence

### 1. Close the version 2 creation contract

Implemented on 2026-10-10; with the 2026-10-17 follow-up below, validated on TEST on 2026-10-20 and released to production on 2026-10-21. Creation requires a valid `format_definition`, validates it before writing, and commits the tournament, organizers, allowed assets, and phase graph in one transaction. Migration `20261009_120000` sets the default to version 2. Merged into `prod` on 2026-10-11. The integration coverage below was added on 2026-10-15. The atomic write guarantees that a created graph is complete, not that it is executable: audit findings 29 (disconnected graphs accepted), 30 (legacy Swiss round limit stricter than the editor), and 32 (malformed definitions throw) were fixed on 2026-10-11 (`b3d19a8f`), validated on TEST, and merged into `prod` the same day; the Swiss round limit is 10 by maintainer decision. Rejected formats now report every issue to the organizer in the creation and editing forms. The suite covers individual and team tournaments in Swiss, league, elimination, and mixed graphs with qualifiers and a direct pass, plus rejected creations that must write nothing; it also checks participant/team legacy aggregates and scheduling relationship values, with the coverage limits recorded below. Writing it fixed three engine rules by maintainer decision (2026-10-15): FIDE first-round Swiss pairing, no repeated Swiss byes, and bye points excluded from OMP.

**Review follow-up (2026-10-17):** the original validator fixes remain effective for their tested cases, but malformed phase descriptions still passed validation and failed during persistence (audit finding 32). Configuration edits validated before writing, yet committed root fields and rule history separately from the graph, so nomination conflicts or persistence failures could leave a rejected edit partly saved (finding 40). Both were fixed the same day, validated on TEST on 2026-10-20, and released to production on 2026-10-21: the validator reports a non-text phase description, and a configuration edit writes the summary fields, rule history, and phase graph in one transaction; a graph that the stored direct passes or the tournament status cannot accept is answered with 409. The lifecycle suite's configuration-edit scenario checks a refused, a malformed, and an accepted edit against the stored configuration.

The creation suite's negative cases are rejected before any write, so on their own they did not prove rollback after a partial insert (finding 41). A further scenario now injects a database failure on the last statement of a valid creation and checks that every creation-owned row rolls back.

- Require a valid phase `format_definition` in the tournament creation API.
- Create the root tournament and its phase graph atomically.
- Change the database and application defaults to version 2 only after the atomic path exists.
- Reject incomplete version 2 tournaments instead of silently retaining a version 1 root row.
- Add integration coverage for individual and team tournaments across Swiss, round robin, elimination, and mixed phase graphs. Done 2026-10-15.

This release establishes that new data cannot recreate the legacy state after cleanup starts.

### 2. Remove frontend version 1 behavior

Implemented (2026-10-09 removal, verified on TEST; 2026-10-10 split; merged into `prod` on 2026-10-11).

- Delete the unused API client methods.
- Remove the hidden version 1 tabs, state, actions, and modals from `TournamentDetail`.
- Keep version 2 competition and overall standings components as the only supported tournament views.
- Split `TournamentDetail` into smaller responsibility-based components during or immediately after the removal, without changing visible behavior.
- Update help hooks only when their related controls are removed or conceptually changed.

Validate tournament viewing, organizer actions, scheduling, standings, replay links, administrative results, and responsive layouts.

### 3. Remove backend version 1 behavior

Implemented on 2026-10-10 (local verification and local replay E2E); merged into `prod` on 2026-10-11. The package already points only to the supported runner (the broken `migrate` script was removed on 2026-10-08). The remaining `competition_model_version` guards stay until step 5.

- Delete unreachable ranking and competition handlers.
- Remove `410 Gone` compatibility shims. The telemetry window was superseded by the maintainer's decision that no client uses them (2026-10-10).
- Remove unused version 1 services, types, validation, and conversion-only code that has no remaining operational or audit purpose.
- Remove the inactive migration runner and obsolete `backend/src/migrations/` tree.
- Repair the backend migration package command so it points to the one supported runner.

Keep conversion reports or historical migration tools outside the runtime path if they are still needed as audit evidence.

### 4. Apply the low-risk schema contraction

Migration written on 2026-10-20 after the production audit above: `20261020_130000_drop_v1_relationship_columns.sql` drops the five columns by name (their single-column indexes go with them) and `schema.sql` no longer declares them. Validated locally on the development database: migration applied, clean load of `schema.sql` with no column difference against the migrated database, `npm run verify`, the lifecycle suite (12 scenarios), whose legacy assertion now checks that the columns no longer exist, and the replay-pipeline suite (26 scenarios).

Restored-clone validation (2026-10-21): a production dump taken before the release of migration `20261020_120000` was restored into a throwaway MariaDB 11.8.6 instance (the production version). The backend's migration runner applied `20261020_120000` and then this migration on the real data: every row count stayed identical, the 17 replays with version 1 ids kept their tournament and phase-engine links, only the live `replays.idx_match_id` index remained among the candidates, and the migrated tables matched a clean `schema.sql` load. The lifecycle suite passed (12 scenarios) against a backend running on that clone, with a minimal forum authentication database for the clone's users. The replay-pipeline suite was not repeated on the clone because it needs the forum game tables and this step does not touch the forum side; its local run above stands. The comparison also showed older, unrelated drift between production and `schema.sql` (index names, text collations, wiki column types, two backup tables), left for a separate review.

Released (2026-10-21): the step was repeated on a second restored clone taken from production after the release of `20261020_120000`, with the same results, then deployed to TEST and to production. In both environments the migrations table ends with `20261020_130000_drop_v1_relationship_columns.sql` and none of the five columns remain. The pre-release production dump is retained outside the repository until the change has run in production for a while.

Use one self-contained MariaDB migration under `backend/migrations/` to remove only fields whose code consumers were removed in earlier releases:

- Old scheduling relationship columns and their indexes.
- Old replay relationship columns and their indexes.
- `matches.round_id` and its index or foreign key, if present in the deployed schema.

Handle `matches_faction_fix_backup_20260429` in a separate migration or operational task after confirming that its backup is no longer required.

Update `backend/src/config/schema.sql` in the same change. Use unqualified table names, preserve the required UUID collations on retained relationships, and validate the migration with the database schema reviewer.

### 5. Consolidate mixed fields

Treat each item as a separate, reviewable change:

- Replace `tournament_ranking` as an implicit seed source with an explicit version 2 seed policy. Done 2026-12-23: seeding uses the ELO of the player or of the two team members.
- Remove obsolete participant and team standings aggregates after reconciliation proves phase standings are authoritative.
- Consolidate participant status fields after checking API compatibility.
- Decide whether tournament summary fields should be retained, derived from the phase graph, or stored as cached values with one authoritative writer.
- Consolidate automatic progression settings into one clearly defined field.
- Normalize converted administrative decisions and then remove the legacy presentation fallback.
- Remove `competition_model_version` last, after no branch, schema default, event, test, or client depends on it.

## Validation matrix

Run the final candidate against a restored production clone. A clean database built from the complete migration history was originally required as well; that run is deferred by maintainer decision (2026-10-21) because a clean installation is not an expected scenario in the short term.

For each supported individual and team format, validate:

- Creation, registration, preparation, and start.
- Swiss pairing (FIDE split in the first round), odd-player Swiss byes given to the lowest-ranked entry without an earlier bye, and out-of-order round completion where supported.
- Round-robin groups, including odd-player rest rounds; a rest keeps its point in the standings but, like a Swiss bye, is excluded from OMP.
- Elimination progression and automatic byes without standings points.
- Played wins, ordinary organizer-recorded wins, and administrative series awards.
- OMP, GWP, and OGP recalculation and group result notification.
- Scheduling proposals and confirmations.
- Replay linking to ranked matches and version 2 games.
- Qualification between phases, final standings, tournament completion, and Discord events.
- Public, participant, organizer, moderator, and administrator views.

The engine self-test and source-based group progression test are insufficient for schema contraction on their own. The database-backed tournament lifecycle suite (`npm run verify:lifecycle`) asserts transactions, stored graph state, standing rows, and progression after each result, and must pass against both databases before steps 4 and 5.

### Coverage added after the 2026-10-17 review

Audit finding 41 found that the lifecycle assertions omitted the legacy replay relationships and `matches.round_id`, and that no scenario created a scheduling proposal, so a zero proposal-link count proved nothing about the scheduling path. Implemented the same day on `test`:

- `npm run verify` refuses any reference to the step 4 relationship columns in the application sources, which covers every code path rather than the exercised ones.
- The lifecycle legacy-field assertion includes replay and match links, and a scheduling scenario proposes and confirms slots for a phase-engine series before checking the stored proposal.
- The replay-pipeline tournament scenarios apply the same assertion after real replay ingestion, including ranked tournament matches.
- Creation rollback after a partial insert and configuration-edit rollback (finding 40) are covered by the lifecycle suite.

These were local results against the development database. For step 4 the lifecycle suite also passed against two restored production clones (2026-10-21, see step 4); step 5 changes need the same restored-clone run. The clean-installation run is deferred (see the validation matrix).

## Deployment and rollback

Use separate releases for code cleanup and destructive schema contraction. Deploy code that no longer uses a field first, observe it, and drop the field in a later release.

MariaDB DDL rollback is limited, so rollback of the contraction release depends on a tested database restore plus the previous application release. Record the backup identifier, restore test result, migration output, schema snapshot, and smoke-test result before promotion.

After each release, monitor unknown-column errors, unexpected `404` responses, replay linking failures, scheduling failures, standings discrepancies, and phase progression errors. Stop the sequence and restore the previous release if any authoritative tournament data cannot be reconciled.

## Completion criteria

The cleanup is complete when:

- All supported tournaments use one version 2 creation and runtime path.
- No runtime code or client method references version 1 competition tables or endpoints.
- No compatibility branch depends on `competition_model_version`.
- Scheduling, replay, and ranked match tables contain only current relationships.
- Participant and team fields have one documented authority for status, seed, and standings.
- The active migration runner, canonical schema, and schema documentation agree.
- Upgrade tests pass against a restored production clone (the clean-install run is deferred, see the validation matrix), and production monitoring shows no legacy traffic or schema errors.
