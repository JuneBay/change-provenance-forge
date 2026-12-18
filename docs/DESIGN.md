# Change Provenance — design

Forge app for Jira (+ Confluence, + Rovo). Category: **Apps for Specialized Industries**. Bonus target: **Best Agents (Rovo)**.

Status: core logic unit-tested locally (`npm test`; the count is in the README). The app is registered and deployed to a Forge demo site, development and production environments, each installed in Jira and Confluence; site results, with the app version each was seen on, are in §10b. The weekly job of §12 ran 8 times on the site from 5 to 17 December 2026 (UTC; 4 in production, 4 in development) with no failure logged; no account was reported closed, so no entry had been redacted on the site by 18 December 2026 (§10b, §12 Limits).

## 1. Problem

Some teams must hand the change history of their work items to someone outside the team: an auditor, a customer, a regulator, a court-appointed expert, or a contractor taking over. Examples: QA sign-off in device or pharma manufacturing, change management in finance, defect tracking between a building contractor and residents.

Jira already keeps a change history. What it does not give the receiving party is a way to check, **without trusting the sender's Jira site**, that the history they received is complete and was not edited. The receiver gets a CSV or a screenshot and has to take it on faith.

## 2. What the app does

1. **Witnesses** the issue changes Jira sends as the 10 subscribed product events (issue, comment, attachment and work log events; no separate comment-edit event) as they happen and appends each one to a per-issue **hash chain**: each entry carries the SHA-256 fingerprint of the entry before it. Editing, inserting or reordering a stored entry, or removing one from the middle, breaks the chain from that point on. Entries cut from the end leave a valid shorter chain; that is caught only with the head record or an anchor (§7).
2. **Compares** the witnessed chain with Jira's own changelog (REST) and shows three kinds of difference: changes Jira has that the app never saw (for example from before installation), changes the app saw that Jira no longer shows, and the same change with different values.
3. **Anchors** the current end of each chain in the selected projects once a day, in app storage and as a new version of a **Confluence page**. Confluence keeps every page version, so an anchor stays readable even if the app's own storage is later rewritten. A chain rebuilt with new fingerprints after an anchor fails the anchor check for the entries that anchor lists — in the panel and the agent against the anchor in app storage, and in the verifier against the root taken from the Confluence page.
4. **Exports** an evidence bundle (one JSON file: entries + anchors) and ships a **standalone verifier** (`tools/verify-bundle.mjs`, 388 lines, Node only, no network, no account). The receiver runs it, compares the anchor roots it prints with the latest version of the Confluence anchor page (or passes one with `--expect-root`), and gets `intact` or the first broken entry.
5. **Answers questions** through a Rovo agent: "is this issue's record intact?", "who changed the priority and when?", "which issues in project QA have a broken record?".

## 3. What is different from Jira's built-in history

| | Jira history | This app |
|---|---|---|
| Who can check it | Someone with access to the site | Anyone with the bundle file and Node.js checks the chain; checking it against an anchor also needs the root from the Confluence page (read access to that page, or a copy of it) |
| Evidence that nothing was removed or edited | None given to the receiver | Hash chain + anchors in Confluence page versions |
| Second, independent record | — | Yes (witnessed from events, compared with Jira) |
| Natural-language questions | JQL / UI | Rovo agent, read-only actions |

The value has to be shown in the demo, not claimed: the demo video shows a tampered copy failing the verifier.

## 4. Architecture

```
Jira events ──► trigger: onIssueEvent ──► appendEntry ──► Forge KVS (per-issue chain)
                                                             │
Issue panel (UI Kit) ◄─ resolver: status / backfill / export ┤
Admin page (UI Kit) ◄─ resolver: load / save / runNow ───────┤
Rovo agent ──► actions (GET): verify-issue, who-changed,     │
               project-summary                               │
Scheduled (daily) ──► runAnchorJob ──► KVS + Confluence page version
Scheduled (weekly) ──► runPersonalDataJob ──► report accounts · redact entries of closed accounts (§12)
Evidence bundle (JSON) ──► tools/verify-bundle.mjs (offline)
```

Code layout:
- `src/chain/` — pure logic, no Forge imports: canonical encoding, entry hashing, ledger (append/read), verify, anchor, reconcile, redaction, event mapping, bundle.
- `src/store/` — `ChainStore` interface, in-memory store (tests), KVS store (Forge).
- `src/service.ts` — operations shared by trigger, panel and Rovo actions (store and changelog reader injected).
- `src/admin.ts` — anchor settings (validation, admin check) and the anchor job (storage, Jira, Confluence and the admin check injected).
- `src/accounts.ts`, `src/privacy.ts` — account index and the weekly personal data job (§12; storage and the reporting request injected).
- `src/access.ts` — who may see what through the Rovo actions (caller from the function context, browse check injected).
- `src/index.ts`, `src/jira.ts`, `src/confluence.ts` — Forge wiring.
- `tools/verify-bundle.mjs` — standalone verifier, re-implements encoding on purpose; a test checks byte-for-byte agreement with the app.

## 5. Data model

Entry (all fields except `hash` are covered by the hash):

```
v, issueId, seq, kind, source ('event' | 'reconcile' | 'app'), eventAt, recordedAt,
actor (accountId), changelogId, refId (comment/attachment/worklog id),
changes[{field, fieldId, from, fromString, to, toString}], prev, hash
(+ redaction, only on kind 'redaction_record', §12)
```

- `hash = SHA-256("IPC1-entry\n" + canonicalJSON(entry without hash))`. Canonical JSON = sorted keys, no whitespace, integers only. (Joining fields with a separator such as `|` would be ambiguous when a value contains it; JSON quoting removes that.)
- Values longer than 2,000 characters are stored as `sha256:<hex>:len=<n>` (KVS values are capped at 240 KiB). The same rule is applied to event payloads and REST changelogs, so they still compare equal.
- `changes` are sorted, so the order Jira lists items in does not matter.
- When `from` or `to` is an account id, its display name (`fromString` / `toString`) is stored as null (§12).

KVS keys: `e:<issueId>:<seq 10 digits>` entry · `h:<issueId>` head hint · `d:<issueId>:<dedupeKey>` duplicate guard, generation 0, and `d:<issueId>:<dedupeKey>#<n>` generation n (§6.3) · `x:<projectKey>:<issueId>` issue registry · `a:<projectKey>:<createdAt 15 digits>` anchors · `l:<projectKey>` copy of the latest anchor (key queries cannot sort newest first) · `s:anchor` settings · `p:<spaceId>:<projectKey>` anchor page id · `u:<accountId>:<issueId>` and `u:<accountId>:settings` account index · `c:<sha256 of accountId>` closed account · `m:account-index` backfill progress · `m:erase:<sha256 of accountId>:<issueId>` erasure progress of one account in one issue · `m:closed-pending:<n>` closed accounts a run did not reach · `m:report-pos` hash of the account where reporting stopped · `m:report-retry` and `m:report-cycle` reporting API answers (§12).

An entry may also be stored in redacted form after an account was closed (§12).

## 6. Delivery and concurrency (from the Forge docs)

- Trigger events are queued and delivered asynchronously, "may take up to 3 minutes". The docs do not promise single or ordered delivery, so the design assumes duplicates and reordering.
- KVS: `get` is strictly consistent, `query` is eventually consistent. Transactions exist (up to 25 ops) but take **no conditions**. The only conditional write is `set` with `keyPolicy: 'FAIL_IF_EXISTS'`.

Therefore:
1. **One writer per slot.** Entry `(issueId, seq)` is written with `FAIL_IF_EXISTS`. A writer that loses the slot reads the winner's entry, moves past it and tries the next slot. Tests: 20 concurrent writers on one issue; 30 issues × 8 writers with random delays → every chain complete and intact.
2. **Entries are the truth; the head record is a hint.** If a writer stopped between writing an entry and moving the head — or the head write itself failed — the next writer steps over the taken slot and repairs the head. A failed head write does not fail the append. Reading walks slots with strict `get` until an empty slot, never relying on `query`.
3. **Duplicates.** Issue updates are keyed by Jira changelog id (`cl.<id>`), others by event type + ref id + timestamp. The guard records when it was claimed and who claimed it (a random token); it is marked released if appending fails, and marked done once the entry is written.
   - **Generations instead of takeover.** KVS has no conditional delete, so "delete the stale guard, then write a new one" would not be atomic: two writers could both delete and both win, and an empty read between them would make the write fail. A guard key, once written, is never deleted or written by anyone but its owner. A writer walks generations 0, 1, 2, … and wins the first one it can create with `FAIL_IF_EXISTS`. An existing generation blocks it unless that generation was released, or was never marked done and is older than 20 minutes (a writer that stopped between claiming and writing); then the writer tries the next generation. Two writers that find the same stale generation race for the next one with `FAIL_IF_EXISTS`, so at most one wins. Generation 0 is the key older versions wrote, so their guards keep working; plain-string guards from versions before 2.3.0 count as done. A writer stops with an error after 50 stale or released generations.
   - **Limits.** A writer that is only slow (not stopped) for more than 20 minutes and then writes its entry, after another writer took the next generation, gives two entries for one change. If marking done fails, a redelivery more than 20 minutes later can do the same. Neither was seen; neither was tested on the site. Generation keys are never cleaned up (a few bytes each).
   - Tests: the same event delivered 10 times at once → recorded once; ten writers that find the same stale guard → one wins (`test/bundle_cli_guards.test.ts`); a stale claim is followed only after 20 minutes, a released one at once, and a finished one never.
4. **Order.** The chain records the order the app *witnessed* changes in, and each entry keeps Jira's own `eventAt` and changelog id. Comparison with Jira history is by changelog id, not by position.

## 7. What it detects and what it does not

Detects (each has a unit test):
- An entry edited in storage (HASH_MISMATCH at that entry).
- An entry edited with its fingerprint recomputed (PREV_MISMATCH at the next entry).
- Entries removed from the middle (SEQ_GAP / PREV_MISMATCH), or from the end when the head record or an anchor is in the bundle (TAIL_MISSING / ANCHORED_ENTRY_MISSING).
- A chain rebuilt end to end after an anchor (ANCHORED_ENTRY_CHANGED / MISSING).
- An edited anchor (ROOT_MISMATCH).
- Entries swapped, duplicated or inserted.
- An entry with a field its fingerprint does not cover (EXTRA_FIELD) or with a field missing (MALFORMED_ENTRY).
- A bundle that lists the same issue twice, or an anchor that lists one issue twice: refused as unreadable (exit 2) by both verifiers, since only one of the copies could be checked against the anchor.
- An entry whose values have the wrong type (MALFORMED_ENTRY — reported, never a crash).
- Differences between the witnessed record and Jira's current history.

Measured locally (`test/edge.test.ts`): all 264 single-value edits across a 12-entry chain are caught, at or before the edited entry, and the app and the standalone verifier report the same reason for each; 2,000 seeded random edits are all caught; verifying 200 issues × 20 entries plus one anchor took under 1 s in every local run recorded on the development PC; the time varies with the load on the PC and with whether the rest of the test suite runs at the same time.

Does not detect / does not claim:
- Entries cut from the end when neither the head record nor an anchor is available (a shorter prefix is itself a valid chain). Bundles exported from the panel carry the head record, and the project's stored anchors if any were taken; a forger can remove both from a copy.
- An edit to an entry made **after the last anchor**, with every later fingerprint recomputed and the head record moved to match: the copy passes until the next anchor, or until it is compared with a copy exported earlier (tested in `test/demo_tool.test.ts`). The same holds for an **old** anchor: it fixes each issue only up to the entry it lists. The verifier prints, for each anchor and issue, `fixes <key> (<id>) up to entry N of M` and names the newer entries as not fixed; the root should come from the latest version of the Confluence page.
- **A bundle cannot vouch for its own anchors.** Whoever edits the entries of a copy can also delete or replace its anchors. Anchors protect only when their root is compared with the copy kept outside the app — the Confluence page version for that day. The verifier always prints each anchor's time and root, prints `ANCHORS none in this bundle` when there are none, and with `--expect-root <root>` reports `intact` only if an anchor with that root is in the bundle and matches the entries, and every issue in the bundle is covered by one of the expected roots; an issue that is not is printed `NOT COVERED` and the result is broken (tests in `test/bundle_scope.test.ts`, `test/bundle_cli_guards.test.ts`).
- An anchor in **app storage** can be rewritten by whoever controls app storage; the panel and the agent check against that copy, so they catch a rewritten chain but not a rewritten chain together with a rewritten anchor. The Confluence page history is the copy that matters.
- A bundle exported for one issue holds only that issue; the other issues an anchor lists are reported as not checked (not as a problem), and each issue shows how many anchors cover it.
- Changes that produce neither an event nor a changelog record.
- **Issue keys, anchor time and anchor scope are labels, outside every fingerprint.** A genuine record of issue id 100 labelled `FIN-7` still verifies; the issue id is what the fingerprints cover. The verifier prints this note on every run (the anchor time/scope note when the bundle has anchors). Ids, keys, scope and site with control characters, line or paragraph separators, bidirectional or zero-width marks (U+200B–200F, U+202A–202E, U+2066–2069, U+FEFF), or more than 255 characters are refused (exit 2), and error messages show such characters as `\u…` escapes, so a crafted label or file cannot print a fake or reordered result line. Not refused: other look-alike characters (for example a different dash); the last line `RESULT:` is the verdict.
- **Who can edit the Confluence anchor page.** Anyone with edit rights on the page can add a version with another root or delete versions. A receiver should look at the page's version history and at who wrote each version, not only at the latest root.
- Someone who controls the app storage **and** the Confluence page history **and** every bundle copy already handed out.
- A Confluence version missing for a day (seen once on the demo site, §10b): the anchor of that day exists only in app storage.
- **Size of an anchor.** One anchor is one KVS value (240 KiB limit): about 2,380 issues per project with 5-digit issue ids (local measurement of the JSON size). A larger project was not tried; the job reports a failed store as `anchor not taken`.
- **The Confluence anchor page shows issue keys** of every issue in the anchor to anyone who can read the space, including issues they cannot open in Jira. Choose a space whose readers may see the project's issue keys.
- **Page found by title.** Without a stored page id the job looks the page up by its title in the space; a page with that title created by someone else would receive the anchor versions. The app does not check who created the page: reading the app's own user to compare with the page author needs a scope the app does not request.
- **A bundle holds the project's anchors whole,** so their roots can be checked; they carry the ids, entry numbers and fingerprints of the project's other issues (no content). The panel refuses a bundle over 2,000,000 bytes (UTF-8) with its size: the bundle travels as a string inside the resolver's answer, which Forge caps at 5 MB, and escaping a quote or line break doubles it.
- Events lost before reaching the app; they show up as "not recorded live" and can be filled in from Jira history, marked `source: reconcile`.
- The app does not give legal validity, certification or compliance. It gives a record that can be checked.

## 8. Rovo agent design

Module `rovo:agent` `provenance-agent` with three `action` modules, all `actionVerb: GET` (read-only).

| Action | Input | Returns |
|---|---|---|
| `verify-issue` | `issueKey` | chain result on its own and against the project's latest stored anchor (ok, entries, brokenAt, reason) + comparison with Jira history |
| `who-changed` | `issueKey`, optional `field`, optional `limit` | entries: time (UTC), account id, kind, source, field changes |
| `project-summary` | `projectKey` | up to 50 tracked issues: ok / broken / differences |

Prompt (`rovo/prompt.md`): always call an action before answering; report only returned values; explain `reconcile` entries as learned afterwards; never claim legal validity; read-only.

Who may see what: the asking account id is read from the context passed to the action function as its second argument (`principal.accountId`, else a top-level `accountId`), never from the payload. The permission checks are made as that user without an `accountId` in the request, so Jira checks the calling user itself (checking another account needs Administer Jira); not tried on the site with a non-admin account. If there is none, the action answers `NOT_FOUND` and logs the context's top-level key names (no values). `verify-issue` and `who-changed` look the issue up as the app, then ask Jira (bulk permissions, as the asking user) whether the asking person can browse it; `project-summary` asks the same for the tracked issues. Each answers about no others (unit-tested; not tried on the site with a second account). Details in `docs/ROVO.md`.

Fill in from Jira history (issue panel) writes to the record, so it runs only for an account with the EDIT_ISSUES permission on the issue (Jira permission check made as that user; `fillInAs`, `mayFillIn`).

Who may do what: the admin page is for Jira administrators only; Fill in needs EDIT_ISSUES on the issue (above). The issue panel and the evidence export have no check in the app beyond Jira deciding who can open the panel. Rovo answers include raw Jira field values (old and new values, as recorded), so text written by other people reaches the agent; the actions are read-only (`GET`).

Rovo usage is billed to the site's Rovo allowance; the developer site provisioned for the contest includes Rovo. The app itself makes no LLM calls (Forge LLM has no free allowance, so it is not used).

## 9. Cost

What the Forge docs say about cost:

- Free allowance is per app, per month: functions 200,000 GB-seconds, KVS reads 0.1 GB, KVS writes 0.1 GB, log writes 1 GB; Forge LLM 0 (not used).
- Within the free allowance no payment is required.
- Registering an app means agreeing to Developer Space terms that include being billed for usage above the free allowance. Without a valid payment method, invoicing fails and, after a 14-day period, apps in that Developer Space are blocked.
- Creating a Developer Space may prompt for billing consent or a payment method.

## 10. To verify on the developer site (results in §10b)

1. Exact shape of `avi:jira:updated:issue` payload: `changelog.id` and `changelog.items[]` field names.
2. Whether `FAIL_IF_EXISTS` errors carry a specific code (the store currently reads the key back to decide).
3. Function time for `project-summary` with 50 issues (each reads its changelog) — may need paging.
4. Confluence v2 page create/update from the scheduled trigger with the app's scopes; `forge lint` on scopes.
5. Rovo `prompt: resource:agent-prompt;prompt.md` resource syntax; action payload field names.
6. UI Kit components used in the panel (`CodeBlock`, `DynamicTable`, `Lozenge`) and on the admin page (`Select` with `isMulti`, `Label`, `Heading`).
7. Admin check: `GET /rest/api/3/mypermissions?permissions=ADMINISTER` called **as the user** (`asUser`) from the admin page resolver — whether it needs user consent first and which scope `forge lint` asks for.
8. `read:space:confluence` for listing spaces (`GET /wiki/api/v2/spaces`); cursor taken from `_links.next`.
9. Scheduled function time with 10 projects (default function timeout); whether `timeoutSeconds` is needed.
10. Saving the bundle as a file. The panel shows the bundle in a code block with its file name and size, to copy and save. If that is not practical on the site, options are a Custom UI download, or attaching the file to the issue (which itself adds a Jira history record, so it would show up as a change not recorded live).

## 10b. Results on the demo site

Versions tried on the site: development 2.0.0, 2.1.0, 2.3.0 and 2.4.0; production 2.0.0. Deployed to development but not tried on the site: 2.2.0 and 2.5.0 to 2.8.0. Version 3 was deployed to development (3.0.0 and later) and, on 4 December 2026, to production; the only version 3 results read from the site are the weekly job's log lines ("App version 3", below), and nothing else was checked on version 3.

Site: a Forge demo site. Projects used: a new team-managed project `QA` and the pre-loaded sample projects `LEO` and `SALES`. Numbers are from a handful of runs (one run each, unless stated).

| # | Result |
|---|---|
| 1 | Works. A status change arrived with `changelogId` "243655" and one change item (`status`, `To Do` → `In Progress`, ids `10000` → `3`). Issue creation arrived as `issue_created` with no changelog id. |
| 2 | Not seen. No duplicate or conflicting write happened in this run. |
| 3 | Only 1 tracked issue in `QA`; the Rovo project summary answered within 10 s. 50 issues not measured. |
| 4 | "Take an anchor now" (admin page, not the scheduled trigger) created one Confluence page per project in space `LEGAL`, author shown as the app, within 10 s for 2 projects. `forge lint`: no issues. The daily scheduled run: see "Daily scheduled anchor, first week" below. |
| 5 | Works. The agent answered the three questions below; each answer quotes the action's `summary` text. |
| 6 | All render: panel (lozenge, buttons, table, code block) and admin page (multi-select, select, buttons, section message, table). |
| 7 | The admin page loaded and saved with no extra consent prompt. |
| 8 | The space list loaded (the site has fewer than 250 spaces, so the next-page cursor was not exercised). |
| 9 | Not measured with 10 projects; 2 projects took under 10 s from the admin page. |
| 10 | The code block shows the bundle (2 entries, panel says 3 KB; 1,376 bytes when minified). Copied out, the standalone verifier reported it intact (exit 0). |

Timing:
- Status change at 03:03:56 UTC; it was in the panel at the next refresh, 03:04:12 UTC (within 16 s).
- Rovo answers appeared within 10 s for each of the 3 questions asked with version 2.0.0/2.1.0. The answers with 2.4.0 were not timed.

Verifier on the site bundle (QA-1, anchor at entry 2):
- unchanged: `OK QA-1 (66400) — 2 entries, intact`, exit 0
- one value edited (`tools/demo/forge-copy.mjs`): `BROKEN at entry 1: HASH_MISMATCH`, exit 1
- value edited and fingerprints recomputed: chain `OK`, then `ANCHOR 2ce53f6e628a… 66400: ANCHORED_ENTRY_CHANGED at entry 2`, exit 1

Backfill on a pre-loaded issue (LEO-23, 9 Jira history records from before install): the panel showed "No changes recorded yet" and a "Fill in 9 change(s) from Jira history" button; after it, 9 entries marked "from Jira history" and "9 match".

Rovo answers (agent "Change Provenance", context QA-1):
- "Is the change record of this issue intact?" → quotes "QA-1: change record intact (2 entries). Matches Jira history (1 changes)."
- "Who changed the status of this issue, and when?" → account id, 03:03:56 UTC, To Do → In Progress, recorded live.
- "Which issues in project QA have a broken change record?" → "QA: checked 1 issue(s); 1 intact, 0 broken; 0 differ from Jira history."

Found on the site:
- "1 entries" / "1 changes" wording; fixed in 2.1.0 (commit e56c277).
- The agent picker lists "Change Provenance" twice under "Others" (plus once as "Recommended"). Later the "All agents" tab also showed two separate cards, both "Change Provenance" by "Issue Provenance" (the app's earlier working name), with different icons. The app has two installations (Jira and Confluence, `forge install list`); whether each one adds an agent is not confirmed. Clicking a card starts an agent session on the open issue (it did on LEO-23; dismissed, nothing was posted).
- In the new Jira issue view the panel is opened from the apps button under the title the first time.
- Typing while the Rovo agent picker is not focused triggers Jira keyboard shortcuts (create issue, add subtask). Nothing was created; worth avoiding while recording.

### Daily scheduled anchor, first week

Scheduled trigger `daily-anchor` (interval: day), projects `QA` and `LEO`, space `LEGAL`.
- App storage: project `LEO` has 8 anchors (seen in the LEO-23 evidence bundle): 2026-11-19 03:07 UTC (admin page), then one each day 2026-11-19 to 11-25, all at 14:40:36–38 UTC. No day missing.
- Confluence: both anchor pages have 7 versions. The version for 2026-11-23 is missing on both pages; the other days are there (14:40 UTC).
- So the job ran on 11-23 and stored the anchor, but writing to Confluence failed for both projects. The reason is unknown: the scheduled job's result went nowhere and the app wrote no log line, so `forge logs` (7 and 10 days) is empty.
- Since 2.2.0 a Confluence failure carries the HTTP status and the start of the response body (e-mail addresses and account ids removed), and the scheduled job writes it to the app log. The anchor is never lost either way (app storage first), but the Confluence copy for that day is not filled in later.

### App versions 2.3.0 and 2.4.0

- 2.3.0 deployed to development; both installations Up-to-date (`forge install list`).
- Panel on LEO-23: "Record intact · 9 entries", "Matches the latest anchor (2026-11-25 14:40:36 UTC, root 99…)", "9 match".
- LEO-22 (4 Jira history records, not used in the video): filled in → "Record intact · 4 entries", "4 match", "Not yet covered by an anchor (latest 2026-11-25 14:40:36 UTC)".
- SALES-11 panel (opened once for this check; nothing filled in): "Record intact · 0 entries", "No anchor taken for this project yet.", "7 not recorded live".
- Rovo with 2.3.0: the permission check made as the app with the caller's account id (`POST /rest/api/3/permissions/check`) returned HTTP 403 (`forge logs`); the action failed closed and the agent answered that it could not verify.
- 2.4.0 (same request made as the user): "Is the change record of this issue intact?" on LEO-23 → "LEO-23: change record intact (9 entries). Matches the latest anchor (2026-11-25T14:40:36.934Z). Matches Jira history (9 changes)."; "Which issues in project LEO have a broken change record?" → "LEO: checked 2 issue(s); 2 intact, 0 broken; 0 differ from Jira history." Not tried: a second account without access.
- Verifier on the site bundle of QA-1 (exported with version 2.0.0): intact with `--expect-root 2ce53f6e…` (exit 0); the recomputed copy with its anchors deleted: `ANCHORS none in this bundle`, exit 0 without `--expect-root`, exit 1 with it.
- The output in the README ("Check a bundle yourself") is from the verifier with the bundle shape checks of version 2.7.0 on that same QA-1 bundle with `--expect-root 2ce53f6e628af422fb2108c4923ce93e942a812a1b951ceb3be539e94fd6a3ee`: anchor taken `2026-11-19T03:07:13.910Z (project:QA)`, `fixes QA-1 (66400) up to entry 2 of 2`, `RESULT: intact`, exit 0. The edited copy: `BROKEN at entry 1: HASH_MISMATCH`, exit 1. The recomputed copy: `ANCHORED_ENTRY_CHANGED at entry 2`, `NOT COVERED QA-1`, exit 1.

### Seen while preparing the video (no screenshot kept)

- SALES-11 (sample project `SALES`): title "Implement AI Tools for Sales Efficiency", priority Highest, status To Do (app 2.3.0, panel lines as above).
- Jira UI language: English. Account language English (US), Jira menus in English.
- Rovo chat: "Change Provenance" appears twice in the @-mention list; the first entry answered (the two 2.4.0 answers above). A new chat with the agent showed the three starter questions from the manifest. The second entry was not tried.
- Admin page location (seen on the production install): Jira admin settings, settings group "Marketplace apps", sidebar section "Apps", entry "Change Provenance — daily anchors" (the development install is listed under it with a DEV label). We reached it from the link `forge install` prints; the clicks from the Jira settings menu to that page were not recorded.

### App versions 2.6.0 and 2.7.0

- Both deployed to development; both installations Up-to-date after each (`forge install list`). `forge lint`: no issues.
- Changes that the site sees: the duplicate guard uses generation keys (§6.3); the daily job continues with the other projects when one project fails (§10a); the admin page says that a saved project or space no longer in the lists is dropped on save. Not run on the site with these versions.

### App version 2.8.0 (one name)

- The app is now called "Change Provenance" everywhere in the manifest and the docs: issue panel title (was "Change provenance"), admin page "Change Provenance — daily anchors" (was "Issue Provenance — daily anchors"), Rovo prompt, verifier header, package name. The bundle format name `issue-provenance-bundle` is unchanged, so bundles exported earlier still verify.
- Confluence anchor pages are now titled "Change Provenance anchors — <project>". The daily job updates the page by its stored page id, so the next anchor renames the existing page and keeps its versions; it does not create a second page (`src/confluence.ts`). Not seen on the site.
- Deployed to development; both installations Up-to-date (`forge install list`). `forge lint`: no issues. Local tests 118/118 at that version.
- At 2.8.0 the name registered in the developer console was still "Issue Provenance" (forge deploy printed "Deploying Issue Provenance"; the agent card showed "by Issue Provenance"). It was later changed in the developer console; whether the agent card and the Confluence byline show the new name was not checked on the site.

### Production environment

- `forge deploy -e production` of commit 199cb1b (same code as development 2.8.0): production version 2.0.0 (production has its own version numbers). `forge lint`: no issues; local tests 118/118 before the deploy.
- Installed on the demo site in Jira and Confluence. `forge install list`: four installations (development and production, each in Jira and Confluence), all Up-to-date. Development and production keep separate app storage. The sharing link (Distribution → Sharing) was not opened.
- Run once in the order the judge steps give, on LEO-22 (times UTC):
  - Panel: the issue shows two "Change Provenance" panels; the production one has no DEV label. Before backfill: "Record intact · 0 entries", "No anchor taken for this project yet", "0 match · 4 not recorded live". After **Fill in 4 change(s) from Jira history**: "Record intact · 4 entries", "4 match · 0 not recorded live · 0 differ · 0 missing from Jira".
  - Admin page: project LEO, Confluence space Tally KB (TK) — not LEGAL, because the development install already writes LEO anchors there and a page with the same title would be found and shared. Saved, then **Take an anchor now**: "Took 1 anchor(s)", LEO 23:51:26, 1 issue, page id 5865474.
  - Confluence: page "Change Provenance anchors — LEO" in Tally KB, root `9fba7adba16d16b98e39caf8b8d9ca02d859894a28e9532280c41eca3cf7db85`, LEO-22 up to entry 4. The page byline says "By Issue Provenance" (the name registered in the developer console).
  - Export: the panel showed the bundle (4 KB) in its code box. Saved to a file and run with `node tools/verify-bundle.mjs <file> --expect-root 9fba7adb…cf7db85`: "OK LEO-22 (64103) — 4 entries, intact; covered by 1 anchor(s)", "EXPECT … found and matches", "RESULT: intact", exit 0. A copy with one changed value (entry 3, ZEOIAOGN-42 → ZEOIAOGN-99): "RESULT: broken", exit 1.
  - Rovo: the @-mention list now shows "Change Provenance" four times. The first entry answered "Is the change record of LEO-22 intact?" with "LEO-22: change record intact (4 entries). Matches the latest anchor (2026-11-26T23:51:26.477Z). Matches Jira history (4 changes)." — the production anchor time, so that entry is the production agent. Response time was not measured. The other three entries were not tried.
- Left in place: the production admin settings (LEO → Tally KB), so the production daily job adds one version to page 5865474 each day.

### App version 3 (personal data reporting, §12)

- The new scope `report:personal-data` makes the deploy a major version: `forge lint` reports one approval ("This deployment triggers a major version upgrade in the default environment because: Change due to scope modification"), and `forge deploy -e development` needs `--approve MAJOR_VERSION_RULE`. Deployed to development as 3.0.0 and later versions of 3 (`forge deploy list -e development` lists the major-3 deployments). Production was deployed as major version 3 on 2026-12-04 00:25 UTC (`forge deploy list -e production`).
- `forge install list` after the deploy: both development installations (Jira, Confluence) "Outdated app" at version 2; the CLI asks to run `forge install --upgrade` to put the new scope into effect. `forge install list` on 2026-12-18 (UTC): all four installations (development and production, each in Jira and Confluence) at version 3, Up-to-date.
- Weekly job on the site (`forge logs`, 20 November to 18 December 2026): 8 runs between 5 and 17 December UTC, 4 per environment; details in §12 Limits. Nothing else of §12 was tried on the site.

## 10a. Anchor settings (admin page)

`jira:adminPage` → resolver `load` / `save` / `runNow` (logic in `src/admin.ts`; tests in `test/admin.test.ts` and `test/bundle_cli_guards.test.ts`).

- **Who:** opening the page, saving and "Take an anchor now" first check that the signed-in user is a Jira administrator (checked as the user, not as the app). Others get `NOT_ADMIN`; nothing is read or written.
- **What is checked before saving:** projects are a list of project keys (normalised to upper case, duplicates dropped, at most 10), each one visible to the app; the Confluence space is empty (anchors stay in app storage only) or a space id visible to the app. If any check fails, nothing is written and the page shows every reason.
- **Settings are written by the admin page,** and by the weekly personal data job, which only clears `updatedBy` when that account was closed (§12). The daily job reads them and never writes them back, so an admin save during an anchor run is not lost. A save at the same moment as the weekly job clears `updatedBy` could be overwritten by that job (KVS has no compare-and-set); the job reads the settings right before it writes. Page ids are kept apart under `p:<spaceId>:<projectKey>`: the first run creates one page per project, later runs add a version to it; choosing another space starts a new page there and keeps the old page id.
- **Failures:** each anchor is stored in app storage first. If writing to Confluence fails for one project, that row reports the error and the other projects continue. The same holds when taking the anchor itself fails for one project (Jira not answering, or a chain longer than the read limit of 10,000 entries): that row says `anchor not taken: …`, the scheduled job writes it to the app log, and the other projects still get their anchor. A failed write of the "latest" copy, or a failed read of the page id, is reported on that project's row, which still says the anchor is stored (tests in `test/bundle_cli_guards.test.ts`).
- **A saved project or space that no longer appears in the lists** (deleted, or no longer visible to the app) is not shown as selected; "Take an anchor now" stays off until the selection is saved again, and saving drops it. The page says so.
- **Stored settings are read defensively:** anything malformed falls back field by field to the defaults; reading never throws.

## 11. Rules check

- New code written during the contest period (first commit 2026-11-18). The hash-chain idea comes from our own earlier project (SnagCheck); no code was copied — the core was rewritten for Forge with a different encoding and storage model.
- Forge app with manifest and Forge modules; uses Jira, Confluence and Rovo.
- English submission.

## 12. Personal data

To enable sharing (installation link), the developer console asks "Does your app store personal data?"; its help text says yes when an app stores data tied to user references (for example account ids) for longer than 24 hours. The app does. This section says what the app does about it; it is not a statement of legal compliance.

### What the app stores about people

| Place | What |
|---|---|
| Chain entries `e:<issueId>:<seq>` | `actor` (account id); account ids as `changes[].from` / `to` of user fields such as assignee. When `from` or `to` is an account id, its display name (`fromString` / `toString`) is stored as null. Entries recorded by earlier versions of the app still hold the names Jira's changelog carried then. A field that carries only a name (no account id) keeps it. |
| Anchor settings `s:anchor` | `updatedBy` (account id of the admin who last saved) |
| Account index `u:…` (below) | account ids, so they can be reported |
| Closed accounts `c:…` | SHA-256 of the account id (no raw id) |

Not personal data in app storage: head hints, duplicate guards (changelog ids, event type, time), the issue registry (issue keys), anchors and the Confluence anchor pages (issue ids and keys, entry numbers, fingerprints). The account index and the personal data job write no account ids to the log; of an HTTP error body only its error codes reach the log when it is JSON with codes; otherwise at most 100 characters, with e-mail addresses and account ids removed (`src/logsafe.ts`). Those 100 characters can still hold other text from the body, such as a person's name. Evidence bundles already exported are copies outside the app.

The comparison with Jira history drops names next to account ids on both sides, so entries recorded with names still match.

### Account index

- One key per account and place: `u:<accountId>:<issueId>` (the chain of that issue has entries naming the account) and `u:<accountId>:settings` (the anchor settings name it). The placeholder account `unknown` (Atlassian's id for an account it cannot name; the privacy guide asks apps not to store personal data for it) is never indexed or reported. Account ids are kept, compared and reported in lower case, so one account written in two letter cases is one account; the app reports the lower-case form. Index keys an earlier version wrote in upper case are read as the same account. Value `{ updatedAt }` = the oldest time the app stored data naming the account there (the reporting API asks for the oldest time).
- Written when an entry is appended (live events and Fill in): for the actor and for every account id in a `from`/`to` value: one that looks like an Atlassian account id (`^[0-9a-f]{24}$`, `^[0-9]+:[0-9a-f-]{36}$`, `^qm:[0-9a-f-]{36}:[0-9a-f-]{1,64}$`, any letter case), or each part of a list value `[id1, id2]` when every part is one (the shape multi-user fields are expected to have; the exact Jira changelog shape for multi-user fields was not checked on a site). Any field whose value has one of these shapes is treated as an account id, for example a 24-hex value in a field that is not a user field; and when an admin saves the anchor settings. Written only when the value changes. A failed index write does not fail the append or the save; it is logged without the account id.
- One key per pair, not one list per account: KVS has no compare-and-set (§6), so a list read and written back by two events at once (a bulk edit) would lose an issue.
- Two first writes for one pair at the same moment can leave the later of the two times (last writer wins).
- Backfill: chains written before the index existed are indexed by the weekly job from the issue registry (`x:` keys, sorted), at most 100 issues and a quarter of the time budget per run. Entries are read one by one with a clock check; accounts are written one by one, every 200 entries and when the issue ends or the run stops. The saved progress (`m:account-index`) is the last entry whose accounts are all written, so after a stop, a failed read or a failed write the next run reads again from there. An issue that fails in 3 runs in a row is skipped and logged. An account id that cannot be a storage key is skipped and counted in the log, without the id; the other accounts of the issue are kept. It also indexes `updatedBy` of the stored settings.

### Weekly job

Manifest: `scheduledTrigger` `weekly-personal-data` (interval `week`) → function `report-personal-data` (`src/privacy.ts`; tests in `test/privacy.test.ts`). Scope `report:personal-data`.

1. Backfill step (above), up to a quarter of the budget.
2. List the `u:` keys and group them by account, and list the closed markers (`c:` keys) once. A settings key whose account the settings no longer name is deleted, not reported. Accounts with a closed marker, a `closed` flag, or in the pending list `m:closed-pending:<n>` (closed accounts an earlier run did not reach; a single `m:closed-pending` key written by an earlier version is merged and deleted) are known to be closed: they are not reported again and are erased first (step 4), until half the budget and for at least a quarter of it, so a week whose reporting uses up the budget still erases them.
3. Report the other accounts in the order of their hash (SHA-256 of the account id, as in the `c:` keys), starting after the position where the last run stopped (`m:report-pos` holds that hash, not an account id; deleted after a full pass). Each account with its oldest `updatedAt` as an ISO time, 90 accounts per request, one request at a time, with the request `privacy.reportPersonalData` sends (`POST /app/report-accounts`), made directly so the job can read the answer's headers. 200 must carry an `accounts` list; 204 means nothing to do. 429: the `Retry-After` seconds are stored (`m:report-retry`) and no report is sent before then. Any other status: the status and the `errorType` are logged, not the message. A failed request, or the budget, stops the reporting for this run and saves the position. After reporting, the known closed accounts not finished in step 2 (an account stopped by the clock inside an issue goes on from that issue) and the accounts reported closed in this run are erased until the budget ends; a long issue is worked batch after batch while time remains. A `Cycle-Period` header is stored (`m:report-cycle`) and logged as received. The app does not follow it yet: the guides say an app must use it instead of the 7-day default but do not give its unit, and the scheduled trigger runs weekly whatever the header says.
4. `closed`: the job first writes the closed marker `c:<sha256>`, then erases each place:
   - an issue: every entry naming the account (`actor`, or a change whose `from` or `to` is the account id or a list containing it, in any letter case) is redacted (below). Entries are read one by one with a clock check, from where the last run stopped (`m:erase:<sha256>:<issueId>`, deleted when the issue is finished); each batch is at most 200 entries and one redaction record, and a batch once found goes on writing until 120 seconds after the budget (step 6);
   - the settings: `updatedBy` is set to null if it is that account.
   An index key (under the name it is stored) is deleted only when its place is done and a re-read shows the key unchanged since the job read it. Otherwise it is kept; the account's closed marker makes the next run erase it without asking again. An index write for an account that has a closed marker marks the key `closed: true`, so data naming a closed account that arrives later (for example, someone unassigns it) is erased by the next run. An entry an earlier redaction record already lists is redacted with that record's time and needs no new record. The records an erasure writes are remembered in its progress key together with the position, because they lie at the end of the chain, past where a scan may stop; so a run that stopped or failed after writing a record reuses it. A second record for the same entry can still appear if the function is ended between writing the record and saving the progress key, or if that progress-key write fails; the chain still verifies (both records list the entry, one matches it). If a write fails mid-batch, the entries already redacted are counted.
5. `updated`: nothing is rewritten. For an account reported `updated`, Atlassian's user privacy guide (https://developer.atlassian.com/platform/forge/user-privacy-guidelines/) says the app's copy of that person's data "has been invalidated" and that apps "must erase or refresh" it. This app does neither: it does not rewrite past records. What stays is the display names that earlier versions of the app stored next to account ids, field values that carry only a name, and names people typed into text fields. The account stays indexed with the oldest time. That `updated` comes back again is not claimed. On the demo site the reporting API answered `updated` for 1 to 3 accounts in each of the 4 runs that reported accounts (Limits, below); the log does not name the accounts, so whether the same account was answered `updated` in more than one run is not known.
6. Time budget 600 seconds. The function runs with `timeoutSeconds: 900` (manifest), the most Forge's invocation limits page allows for scheduled triggers (default 55 seconds). The clock is checked before every reporting request, every storage call of the settings clean-up, every entry read (backfill and erasure) and every account and place of the erasure; once the budget is used up, nothing new is started. An erasure batch already found (at most 200 entries) goes on writing until 120 seconds after the budget, then stops and is finished by the next run with the same record. Places reached but not finished stay indexed; closed accounts not reached are kept, all of them, in the pending list (`m:closed-pending:<n>`, 1,000 ids per key so each value stays under 240 KiB) that the next run erases first. One summary line (counts) is logged even when a step fails, plus one line per failure. Not bounded by the clock inside one step: the key listings (`x:`, `u:`, `c:`, `m:closed-pending:`, one query each, all pages) and one report request in flight. The invocation limits page gives 180 seconds as the "single outbound request timeout" for async events; the value for scheduled triggers was not checked. A local test with storage costing 30 ms per call reports 2,000 accounts (23 requests) within the budget; another stops an erasure batch at the grace time when each write takes 2 seconds.
   A local test with 2,000 accounts at 30 ms per storage call and 180 seconds per report request erases the 100 known closed accounts in the first run, saves the reporting position, and the next run starts after it.

### Redaction

A redaction must not break the chain, and it must not let the fields an entry keeps be changed unnoticed. So it happens in two writes:

1. A **redaction record** is appended to the chain: an ordinary hashed entry with `kind: "redaction_record"`, `source: "app"`, no actor, no changelog or ref id, no changes, and a `redaction` field covered by its fingerprint:

   ```json
   { "reason": "account_closed", "at": <epoch ms>,
     "entries": [ { "seq": 3, "kept": "<SHA-256 of the redacted entry as stored>" } ] }
   ```

   `kept` = SHA-256 of `"IPC1-redacted\n"` + the canonical JSON of the redacted entry below.
2. Each listed entry is overwritten in place with its redacted form:

   ```
   v, issueId, seq, kind, source, eventAt, recordedAt, changelogId, refId, prev, hash,
   redacted: { reason: "account_closed", at }
   ```

   `actor` and `changes` are gone (including other people's values in the same change). `hash` and `prev` stay, so the next entry still links to it and anchors still match.

If the run stops between the two writes, the record lists entries that are still whole; the verifiers accept that, and the next run redacts them with that record's time (the record is remembered in the progress key), so no new record is written for them. `ChainStore.redactEntry` overwrites a slot only when it holds the same fingerprint and is not redacted yet.

### What the verifiers check and show

Both verifiers (`src/chain/verify.ts`, `tools/verify-bundle.mjs`; same rules and reasons, tested):
- A redacted entry must have exactly the fields above (one missing → `MALFORMED_ENTRY`, one more → `EXTRA_FIELD`), `redacted` exactly `{ reason: "account_closed", at: <time> }`, a known change kind, source `event` or `reconcile`, times as times, `changelogId` and `refId` string or null. `v`, `issueId`, `seq`, the fingerprint format and the link to the entry before are checked as for every entry; the fingerprint is not recomputed.
- Every redacted entry must be listed by a **later** redaction record in the same chain with a matching `kept` digest: none lists it → `REDACTION_NOT_RECORDED`; a record lists it with another digest and none with a matching one → `REDACTION_MISMATCH`.
- A redaction record must list earlier entries, in ascending order, each once, 1 to 500 of them; its own fingerprint is checked like any entry's.

The standalone verifier prints the count on the issue line and one line per redacted entry (from `test/privacy.test.ts`):

```
OK     LEO-23 (64104) — 4 entries, intact, 2 redacted; covered by 1 anchor(s)
REDACTED LEO-23 (64104) entry 1 (listed in redaction record entry 4): removed after account closure. The removed content cannot be checked; the fields kept are checked only against the redaction record, and a redaction record written by someone with access to the app storage cannot be told apart from a real one
```

A bundle without redacted entries prints as before. Panel: a redacted row shows no account and `<kind>: removed after account closure`; the redaction record shows as `redaction_record: entry … removed after account closure`, recorded `by this app`; a line gives the count with the same caveat. Rovo: `verify-issue` has `removedAfterAccountClosure` (entry numbers) and `comparedWithJira.removedAfterAccountClosure`; `who-changed` lists redacted rows with `note: "removed after account closure"` (with a field filter they are counted in the summary, since their fields are unknown) and leaves redaction records out; `project-summary` has the count. Panel and summaries read as before when there are none.

Comparison with Jira history: a redacted change counts as `redacted`, not as matched or different, and is not offered for Fill in (that would bring the erased data back; its duplicate guard would also block it).

### Tests of attacks

`test/privacy.test.ts` runs, with both verifiers: an entry redacted and its kept fields changed without a record (`REDACTION_NOT_RECORDED`); an entry changed in storage (`HASH_MISMATCH`) and then marked redacted, at the head entry (`REDACTION_NOT_RECORDED`); each kept field and `redacted.at` changed under a real record (`REDACTION_MISMATCH`); an unknown kind or source; a redaction record turned into a redacted entry; records that list a later entry or the same entry twice; changed `prev`, `hash`, extra and missing fields.

### Limits

- For an account reported `updated`, Atlassian's user privacy guide (https://developer.atlassian.com/platform/forge/user-privacy-guidelines/) says the app's copy of that person's data "has been invalidated" and that apps "must erase or refresh" it. This app does neither: it does not rewrite past records. What stays is the display names that earlier versions of the app stored next to account ids, field values that carry only a name, and names people typed into text fields.
- A redacted entry's removed content cannot be checked. Its kept fields are checked only against the redaction record.
- Anyone able to write the app storage can redact any entry and write a matching redaction record. That hides the entry's content, and the same forged redaction can also change the kept fields of that entry (kind, source, eventAt, recordedAt, changelogId, refId) and still verify, if they append a matching redaction record, because `kept` is only a digest the forger computes. It is always shown (both verifiers, panel, Rovo). An anchor taken before the record shows the record among the entries newer than the anchor; it cannot tell a real record from a written one, and neither can anything else in the app. "account_closed" is the app's statement, not something the verifier can check.
- Only account ids as actor or field value (one id, or a list of ids) are matched, in any letter case; a name without an account id, or an account id inside free text or inside a long value stored as a digest, is not found. Only the places the index lists are erased; an index write that failed (logged) is not repaired later, since the backfill runs once.
- A save of the anchor settings at the same moment as the job clears `updatedBy` can be overwritten by the job.
- Bundles exported before a redaction keep the content; they are outside the app.
- The closed markers `c:…`, the backfill progress `m:account-index` and the report keys `m:report-retry` / `m:report-cycle` are never deleted (a few bytes each). The erasure progress keys `m:erase:…` are deleted when their issue is finished, the pending-list keys when the list is empty, `m:report-pos` after a full reporting pass.
- On the site (`forge logs` read on 18 December 2026 for 20 November onward; times UTC), the weekly trigger ran 8 times between 5 and 17 December 2026, 4 in production and 4 in development. Each run logged one `Personal data report:` line and no `Personal data report failed` line. Four runs reported 3 accounts each, and the reporting API answered `updated` for 1 to 3 of them; the other four runs had 0 accounts in their index. In each environment the runs alternated between 3 and 0 accounts, 3.5 days apart, so runs with the same count came 7 days apart; each environment has a Jira and a Confluence installation, and which installation each run belonged to was not logged. Not seen on the site by 18 December 2026: an account reported closed, and so any redaction (all 8 runs: `0 closed`, `0 entr(ies) redacted`). Run time with many issues was not measured; a site with many tracked issues needs several weekly runs to finish the backfill.
