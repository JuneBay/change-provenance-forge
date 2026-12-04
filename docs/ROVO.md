# Rovo agent — action contracts

Agent `provenance-agent` ("Change Provenance"), prompt in `rovo/prompt.md`. Three actions, all `actionVerb: GET` (read-only). Implementation and validation: `src/rovo.ts`; tests: `test/rovo.test.ts`.

Every result has `ok`. Success results carry a `summary` sentence; the prompt tells the agent to quote it first (whether it does is up to the agent: 6 answers recorded in DESIGN §10b with a successful action, not measured). Failures carry `error` + `summary`.

**Who may see what.** The actions read Jira and app storage as the app. Order: `verify-issue` and `who-changed` first look the issue up as the app (`getIssueRef`), then ask Jira (bulk permissions API, `BROWSE_PROJECTS`, made as the asking user, with no `accountId` in the request, so Jira checks the calling user; not yet tried on the site with a non-admin account) whether the asking person can browse it; `project-summary` takes the tracked issues from app storage, then asks the same for all of them. Each answers about no others: an issue they cannot see gets the same `NOT_FOUND` as an issue that does not exist, and `project-summary` counts only visible issues. If Jira cannot answer, the action fails and shows nothing. The asking account id is taken only from the context passed to the action function as its second argument: `principal.accountId` (the Forge "Function arguments" reference: "Context is the same for all modules"), else a top-level `accountId` (`src/access.ts`). Nothing in the payload is used. With no account id there, the action answers `NOT_FOUND`, shows nothing, and logs the context's top-level key names (no values). Whether the context on the site carries `principal.accountId` for Rovo actions was not checked. On the demo site the check as the app with the caller's account id was refused (HTTP 403); as the user it works. The refusal path is unit-tested; it was not tried on the site with a second account.

## Errors (all actions)

```json
{ "ok": false, "error": "INVALID_INPUT", "summary": "issueKey must look like QA-12." }
{ "ok": false, "error": "NOT_FOUND", "summary": "Issue QA-999 was not found, or the app cannot see it." }
```

Input rules: issue keys are trimmed and upper-cased, then must match `^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,17}$`; project keys `^[A-Z][A-Z0-9_]{0,254}$` (`src/rovo.ts`).

## verify-issue

Input: `issueKey` (string, required).

```json
{
  "ok": true,
  "issueKey": "QA-1",
  "summary": "QA-1: change record BROKEN at entry 2 of 2 — Entry content does not match its fingerprint (it was changed after it was written). No anchor has been taken for this project yet. Compared with Jira history: 2 match, 1 in Jira history but not recorded live.",
  "record": { "intact": false, "entries": 2, "firstBrokenEntry": 2, "reason": "HASH_MISMATCH", "reasonText": "Entry content does not match its fingerprint (it was changed after it was written)." },
  "anchor": { "checked": true, "covers": false, "takenAt": null, "root": null },
  "comparedWithJira": { "matching": 2, "notRecordedLive": ["13"], "missingFromJira": [], "differentValues": [] }
}
```

`reason` is one of `UNSUPPORTED_VERSION`, `WRONG_ISSUE`, `SEQ_GAP`, `PREV_MISMATCH`, `HASH_MISMATCH`, `BAD_HASH_FORMAT`, `TAIL_MISSING`, `HEAD_MISMATCH`, `MALFORMED_ENTRY`, `EXTRA_FIELD`, `REDACTION_NOT_RECORDED`, `REDACTION_MISMATCH` (the chain on its own), or `ANCHORED_ENTRY_CHANGED`, `ANCHORED_ENTRY_MISSING`, `ROOT_MISMATCH` (the chain against the project's latest stored anchor: the record was changed after that anchor). The id lists hold Jira changelog ids.

The output also has `removedAfterAccountClosure` (entry numbers of entries redacted after an account was closed, DESIGN §12; empty when none) and `comparedWithJira.removedAfterAccountClosure` (how many changes were not compared for that reason). When there are any, the summary adds, for example, "2 entries removed after account closure: the removed content cannot be checked; the fields kept are checked only against the redaction record, and a redaction record written by someone with access to the app storage cannot be told apart from a real one." and "2 changes not compared: removed after account closure."; otherwise the summary is unchanged. The entry count includes the app's redaction records.

`anchor`: `checked` is false only when the project is unknown; `covers` says whether the latest anchor lists this issue; `takenAt` and `root` describe that anchor (null when the project has none). The summary adds "Matches the latest anchor (…)", "Not yet covered by an anchor (latest …)" or "No anchor has been taken for this project yet." Example from the demo site on LEO-23: "LEO-23: change record intact (9 entries). Matches the latest anchor (2026-11-25T14:40:36.934Z). Matches Jira history (9 changes)."

## who-changed

Input: `issueKey` (string, required) · `field` (string, optional, name or id, case-insensitive, ≤ 100 chars) · `limit` (integer, optional, 1–50, larger values are capped at 50, default 50).

One row per changed field, newest first. Entries without field changes (comments, attachments, worklogs) appear as one row whose `field` is the entry kind.

```json
{
  "ok": true,
  "issueKey": "QA-1",
  "field": "Status",
  "summary": "QA-1: 3 recorded change(s) to \"Status\"; latest 2026-11-19T01:02:00.000Z by acc-c; showing newest 2.",
  "changes": [
    { "entry": 3, "at": "2026-11-19T01:02:00.000Z", "account": "acc-c", "recorded": "live", "field": "status", "from": "Open", "to": "Done" },
    { "entry": 2, "at": "2026-11-19T01:01:00.000Z", "account": "acc-b", "recorded": "live", "field": "status", "from": "In Review", "to": "Open" }
  ],
  "shown": 2,
  "total": 3
}
```

`recorded` is `"live"` (witnessed from an event) or `"from Jira history"` (filled in afterwards by reconciliation). For user fields such as assignee, `from` and `to` are account ids: the app does not store display names next to them (entries recorded by earlier versions may still show names).

Redaction records (entries the app writes when it redacts, DESIGN §12) are not listed. Entries redacted after an account was closed: without `field` they are listed as one row each with `account: null`, `field` = the entry kind, `from`/`to` null and `note: "removed after account closure"`, and the summary ends with "N entries removed after account closure (listed without account or values)."; with `field` they are not listed (their fields are unknown) and the summary ends with "N entries removed after account closure; whether they changed "<field>" cannot be told.".

## project-summary

Input: `projectKey` (string, required). Checks up to 50 tracked issues in key order (`QA-2` before `QA-10`).

```json
{
  "ok": true,
  "projectKey": "QA",
  "summary": "QA: checked 50 issue(s) (first 50 of 55 tracked issues); 49 intact, 1 broken (QA-2); 1 differ from Jira history.",
  "tracked": 55,
  "checked": 50,
  "broken": [{ "issueKey": "QA-2", "firstBrokenEntry": 1, "reason": "HASH_MISMATCH" }],
  "differsFromJira": [{ "issueKey": "QA-10", "notRecordedLive": 1, "missingFromJira": 0, "differentValues": 0 }],
  "intact": 49
}
```

The output also has `removedAfterAccountClosure` (entries redacted after an account was closed, over the checked issues); when it is above 0 the summary ends with "N entries removed after account closure.".

## Checked on the demo site, and still open

1. Payload shape: inputs arrive as top-level properties (the actions read `issueKey` and `projectKey` that way and answered on the demo site). Open: whether the function context carries the asking account id on the site, now that nothing in the payload is read (see "Who may see what").
2. Open: whether `integer` inputs arrive as numbers or strings (both are accepted; `limit` was not used on the site).
3. Open: run time of project-summary for 50 issues (each reads its Jira changelog). Timed only with 1 issue (within 10 s); the run with 2 issues answered but was not timed.
4. Open: an issue deleted in Jira stays registered for its project (`src/index.ts`, issue registry); what that does to `project-summary` and its permission check was not tried on the site (it needs a tracked issue deleted there).
