# Change Provenance

**A change record for Jira issues that the receiver can check offline, against fingerprints kept in Confluence.**

A Forge app for Jira, Confluence and Rovo, built for Codegeist 2026.

Run on a Forge demo site (development and production environments): live recording, backfill from Jira history, the admin page, daily anchors written to Confluence, the anchor check in the panel and in the Rovo agent, and the standalone verifier on a bundle exported from the site. The weekly personal data job (below) ran 8 times on the site from 5 to 17 December 2026 (UTC; 4 in production, 4 in development) with no failure logged. The reporting API answered `updated` for some accounts (nothing is rewritten; see Personal data below), and no account was reported closed, so no entry had been redacted on the site by 18 December 2026 (details in the Limits of [DESIGN §12](docs/DESIGN.md#12-personal-data)). Site results, with the app version each was seen on, are in [DESIGN.md §10b](docs/DESIGN.md#10b-results-on-the-demo-site). Other numbers below are from local tests and say so.

## Why

Teams often hand the change history of their work to someone outside the team — an auditor, a customer, a contractor taking over. The receiver gets an export and has to trust it. Jira keeps a history, but it gives the receiver no way to check that the copy is complete and unedited without access to the sender's site.

## What it does

| | |
|---|---|
| **Records** | The issue changes Jira reports to apps as events — issue created, updated or deleted; comment added or deleted; attachment added or deleted; work log added, updated or deleted — as they happen, in a per-issue hash chain. Each entry carries the SHA-256 fingerprint of the entry before it, so editing, inserting or reordering a stored entry, or removing one from the middle, breaks the chain from that point on. Entries cut from the end leave a shorter chain that is valid on its own; that is caught only with the recorded chain end or an anchor (see below). No separate comment-edit event is subscribed; whether comment edits arrive through the comment event was not checked on the site. |
| **Compares** | The record with Jira's own change history: what matches, what the app did not see live (for example from before installation), what Jira no longer shows, and what differs. |
| **Anchors** | Once a day, for the projects an admin selects, the current end of each chain is stored in app storage and, if a Confluence space is selected, added as a new version of one Confluence page per project. Confluence keeps the earlier versions. A rewrite of entries the anchor lists fails the check against that anchor — **provided the anchor itself is compared with its Confluence copy** (see below). |
| **Exports** | An evidence bundle — one JSON file with the issue's entries, its recorded chain end and the project's stored anchors. |
| **Verifies offline** | `tools/verify-bundle.mjs`: one file, Node.js only, no network, no Atlassian account. Prints each issue's result, every anchor's time and root fingerprint, and `intact` or `broken`. |
| **Answers** | A Rovo agent with three read-only actions: "Is the record of QA-12 intact?", "Who changed its priority, and when?", "Which issues in QA have a broken record?" Each action checks with Jira, as the asking person, which issues that person can browse and answers about no others (unit-tested; not tried on the site with a second account). The prompt tells the agent to call an action before answering and to quote its summary line; each of the 6 answers recorded in DESIGN §10b with a successful action did (3 with development version 2.0.0 or 2.1.0, 2 with 2.4.0, 1 with production 2.0.0). |

## How it works

```
Jira events ──► trigger ──► append entry ──► Forge KVS (one chain per issue)
                                               │
Issue panel ◄── status · fill in from history · export bundle
Rovo agent ──► verify-issue · who-changed · project-summary   (all GET)
Daily job ───► anchor (chain ends of the selected projects) ──► KVS + Confluence page version
Weekly job ──► report stored account ids · redact entries of closed accounts
Admin page ──► projects + Confluence space for anchors · take an anchor now
Bundle.json ─► verify-bundle.mjs (offline)
```

- **Fingerprint** = SHA-256 over a canonical JSON form of the entry (sorted keys, no whitespace, integers only), with a version prefix.
- **Concurrency.** Forge delivers events through a queue; the docs do not promise single or ordered delivery. Each chain slot is written with KVS `FAIL_IF_EXISTS`, so exactly one writer wins a slot and the others move to the next. Duplicate deliveries are dropped by a key per change (Jira changelog id for issue updates; event type, ref id and time for the other events); the duplicate guard is never deleted or overwritten by another writer (a stopped writer's guard is followed by a new generation of the key, again written only if absent).
- **The record says how it learned each change:** `live` (from an event), `from Jira history` (filled in afterwards) or `by this app` (a redaction record, below).
- **The panel and the agent check the chain on its own and against the project's latest stored anchor.**
- **Who may do what.** The admin page (view, save, take an anchor now) is for Jira administrators only. "Fill in from Jira history" in the panel is for people who can edit the issue (Jira permission check made as that person). The issue panel and the evidence export have no check in the app beyond Jira deciding who can open the panel.

Full design: [`docs/DESIGN.md`](docs/DESIGN.md) · Rovo action contracts: [`docs/ROVO.md`](docs/ROVO.md)

## Check a bundle yourself

```bash
node tools/verify-bundle.mjs bundle.json
node tools/verify-bundle.mjs bundle.json --expect-root <root fingerprint from the Confluence anchor page>
```

```
OK     QA-1 (66400) — 2 entries, intact; covered by 1 anchor(s)
NOTE   issue keys (like DEMO-1) are labels; only the issue id is inside the fingerprints
ANCHOR 2ce53f6e628a… taken 2026-11-19T03:07:13.910Z (project:QA): checked 1 issue(s)
       root 2ce53f6e628af422fb2108c4923ce93e942a812a1b951ceb3be539e94fd6a3ee
       fixes QA-1 (66400) up to entry 2 of 2
NOTE   an anchor's time and scope are labels; only issue ids, entry numbers and fingerprints are inside its root
EXPECT 2ce53f6e628af422fb2108c4923ce93e942a812a1b951ceb3be539e94fd6a3ee — found and matches
RESULT: intact
```

(Output on a bundle of QA-1 exported from the demo site, with the root from that day's Confluence anchor page. The current verifier prints the same lines on this bundle; for redacted entries it adds one REDACTED line each and a count on the OK line.)

Exit code `0` intact · `1` broken · `2` unreadable (not a bundle, a field of the wrong type, control characters, line separators, bidirectional or zero-width marks, or more than 255 characters in an id, key, scope or site, the same issue listed twice, an anchor listing an issue twice, a file over 100 MiB) or a bad `--expect-root` argument.

The verifier needs only Node.js (no packages). It reads the file as UTF-8, with or without a byte-order mark, or as UTF-16 with a byte-order mark. It was run with Node.js 24.13.0; it uses `Object.hasOwn`, which Node.js has since 16.9.

**Why `--expect-root`.** Whoever can edit the entries in a bundle can also delete or replace its anchors; a bundle cannot vouch for itself. The anchors add protection only when their root fingerprints are compared with the copy outside the app: the versions of the Confluence anchor page. The verifier always prints every anchor's root (or `ANCHORS none in this bundle`). With `--expect-root`, it reports `intact` only if an anchor with that root is in the bundle and matches the entries, and every issue in the bundle is covered by one of the expected roots (an issue that is not is printed as `NOT COVERED` and the result is `broken`).

**Take the root from the latest version of the Confluence anchor page.** An anchor fixes each issue only up to the entry it lists; the verifier prints, for example, `fixes QA-1 (66400) up to entry 2 of 5; entries 3–5 are newer than this anchor and not fixed by it`. Entries after an old anchor can be rewritten without failing that anchor, so an older root proves less.

**Issue keys, anchor time and scope are labels.** Only issue ids, entry numbers and fingerprints are inside the fingerprints; the verifier prints this (the anchor line only when the bundle has anchors).

**A bundle holds the project's anchors whole**, so their roots can be checked. They carry the issue ids, entry numbers and fingerprints of the project's other issues (no content). The panel refuses a bundle over 2,000,000 bytes and says how large it would be.

The verifier re-implements the encoding on purpose so it can be read on its own (388 lines); a test checks that it agrees with the app byte for byte.

## Personal data

Privacy policy: [PRIVACY.md](PRIVACY.md)

What the app stores about people:
- In entries: the account id of who made the change (`actor`), and account ids as the old or new value of user fields such as assignee. Display names of user fields are not stored next to an account id; entries recorded by earlier versions of the app still hold the names Jira's change history carried then.
- In the anchor settings: the account id of the admin who saved them.

A weekly job reports these account ids through Atlassian's personal data reporting API (scope `report:personal-data`), with the oldest time the app stored data about each. For an account reported `closed`, the app **redacts** every entry naming it and clears the admin's account id in the settings if it is that account. A redaction:
1. appends a `redaction_record` entry to the chain, which lists each entry it redacts with a digest of what that entry keeps (kind, source, times, changelog and ref ids, fingerprints);
2. then replaces each listed entry with a form without `actor` and `changes`, keeping `hash` and `prev`, so the chain still links and anchors still match.

Both verifiers accept a redacted entry only when a later redaction record lists it with a matching digest, and print each one:

```
OK     LEO-23 (64104) — 4 entries, intact, 2 redacted; covered by 1 anchor(s)
REDACTED LEO-23 (64104) entry 1 (listed in redaction record entry 4): removed after account closure. The removed content cannot be checked; the fields kept are checked only against the redaction record, and a redaction record written by someone with access to the app storage cannot be told apart from a real one
```

(from the local tests). The panel and the Rovo actions show such entries as "removed after account closure".

Limits:
- For an account reported `updated`, Atlassian's user privacy guide (https://developer.atlassian.com/platform/forge/user-privacy-guidelines/) says the app's copy of that person's data "has been invalidated" and that apps "must erase or refresh" it. This app does neither: it does not rewrite past records. What stays is the display names that earlier versions of the app stored next to account ids, field values that carry only a name, and names people typed into text fields.
- A redacted entry's removed content cannot be checked. Its kept fields are checked only against the redaction record.
- Anyone able to write the app storage can redact an entry and write a matching redaction record. That hides the entry's content, and the same forged redaction can also change the kept fields of that entry (kind, source, eventAt, recordedAt, changelogId, refId) and still verify, if they append a matching redaction record. It is always shown: the verifier lists every redaction, and so do the panel and Rovo. An anchor taken before the record shows the record as newer than the anchor; it cannot tell a real record from a written one.
- Only account ids are found: as the actor, or as the old or new value of a field (one id, or a list of ids). Any value shaped like an account id counts as one. A name without an account id (for example in a field that carries only text) or an account id inside free text is not found. Only the issues the app's account index lists are searched.
- Bundles exported before a redaction keep the content.

Details: [DESIGN §12](docs/DESIGN.md#12-personal-data). This describes what the app does; it is not a statement of legal compliance.

## What it does not do

- It cannot detect changes that produce neither a Jira event nor a Jira history record.
- An edit made **after the last anchor**, with every later fingerprint recomputed, passes until the next anchor (or until it is compared with a copy exported earlier).
- Entries cut from the end are caught only with the recorded chain end or an anchor. Bundles exported from the panel include the recorded chain end, and the project's stored anchors if any were taken (none until an admin has selected the project); a forger can remove both from a copy — again, compare the anchor root with Confluence.
- Anyone who can edit the Confluence anchor page can add a version with another root or delete versions. A receiver should look at the version history of that page and who wrote each version.
- Rovo answers include raw Jira field values, so text written by other people reaches the agent. The actions themselves are read-only (`GET`).
- Anchors in app storage can be rewritten by whoever controls app storage; the Confluence page history is the copy that matters. On the demo site one day's Confluence version is missing on both anchor pages (that day's anchor is in app storage; the reason was not logged by the app version running then).
- One anchor is stored as one KVS value (240 KiB limit): about 2,380 issues per project with 5-digit issue ids (local measurement of the JSON size). A larger project was not tried; the job reports a failed store as "anchor not taken" in its log.
- The Confluence anchor page lists the issue keys of every issue in the anchor; anyone who can read that space sees them, including keys of issues they cannot open in Jira.
- If no page id is stored, the app finds the anchor page by its title in the space; a page with that title created by someone else would receive the anchor versions. The app does not check who created it (that needs a further scope).
- It cannot help if one party controls the app storage, the Confluence page history and every bundle already handed out.
- It gives a record that can be checked. It does not give legal validity, certification or regulatory compliance.

## Development

```bash
npm install
npm test           # 188 unit tests (node:test + tsx)
npm run typecheck
```

| Path | |
|---|---|
| `src/chain/` | Pure logic, no Forge imports: encoding, entries, ledger, verify, anchors, reconciliation, redaction, event mapping, bundle |
| `src/store/` | Storage interface, in-memory store (tests), Forge KVS store |
| `src/service.ts`, `src/rovo.ts`, `src/admin.ts`, `src/registry.ts`, `src/access.ts` | Operations, Rovo action contracts, anchor settings and the daily anchor job, who may see what |
| `src/accounts.ts`, `src/privacy.ts` | Account index and the weekly personal data job |
| `src/index.ts`, `src/jira.ts`, `src/confluence.ts`, `src/frontend/` | Forge wiring |
| `manifest.yml` | Registered app; `forge lint` passes |
| `rovo/prompt.md` | Agent instructions |
| `tools/verify-bundle.mjs` | Standalone verifier |
| `tools/demo/forge-copy.mjs` | Test tool for the demo only: makes a deliberately falsified copy of a bundle (with or without recomputed fingerprints) to show what the verifier catches |

Local test results: all 264 single-value edits across a 12-entry chain are caught, and both verifiers report the same reason; 2,000 seeded random edits are all caught; 30 issues × 8 concurrent writers produce complete, intact chains. Verifying 4,000 entries (200 issues × 20) plus an anchor took under 1 s in every local run recorded on the development PC; the time varies with the load on the PC and with whether the rest of the test suite runs at the same time.

## License

MIT — see [LICENSE](LICENSE).
