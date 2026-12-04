# Change Provenance — Privacy Policy

Last updated: 2026-12-04

This policy describes what the Forge app **Change Provenance** (published by Macrobay, Republic of Korea) stores, where it stores it, who receives it, and how stored personal data is handled. It covers the app only. It is a description of what the app does, not a statement of legal compliance.

## What the app stores

The app keeps a change record for Jira issues in the projects of a site where it is installed. For each recorded change it stores:

1. The Jira issue id.
2. The Atlassian account id of the person or app that made the change, as Jira reports it.
3. The changed fields with their old and new values, as Jira's change history carries them. When a value is an account id (for example in the Assignee field), the app stores the account id and not the display name next to it. A field value that carries only a name and no account id is stored as Jira gives it. Records written by earlier versions of the app may contain the display names Jira recorded at that time. Values of text fields (for example Summary or Description) are stored as text up to 2,000 characters and, above that, as a SHA-256 digest together with the length of the text; such text can contain names or mentions that people typed.
4. Ids of comments, attachments and work logs that a change refers to. The app does not store the text of comments or the content of attachments.
5. Times (when Jira says the change happened and when the app wrote the record) and the SHA-256 fingerprints that link the records.

It also stores:

1. An index of account ids (in lower case) and the issues they appear in, used for the weekly report described below. The account id `unknown` is not indexed.
2. For every account reported as closed: until its removal is finished, the account id stays in the index for the issues not yet cleared (or, if a weekly run ends before reaching it, in a list of pending removals) together with a progress marker per issue; and, without end (see Retention), a SHA-256 digest of the lower-case account id, so that the account's data is removed again if the id shows up in a later change. The digest has no secret added, so it can be matched against a known account id.
3. Where a weekly report stopped: the SHA-256 digest of one account id, kept until the next run has gone once through all accounts.
4. Anchor settings: the chosen projects, the Confluence space, the time of the last save and the account id of the administrator who saved it.
5. Daily anchors: for each chosen project, the issue ids, entry numbers and fingerprints at that time.
6. Technical bookkeeping without personal data: which issue ids belong to which project with their issue keys, the ids of the Confluence anchor pages, the recorded end of each chain, keys that stop a change from being recorded twice, and other progress markers of the weekly job (backfill position, retry time, report cycle).

## Where it is stored and who receives it

1. Records, the index, settings and anchors are kept in Atlassian Forge hosted storage for the installation. Atlassian states that this storage is held in the same location as the host Atlassian app.
2. If an administrator chooses a Confluence space, the app writes a daily anchor page there. The page lists issue keys, issue ids, entry numbers, fingerprints and times. It contains no account ids and no field values. People who can read the page can see the keys of issues they may not be allowed to open.
3. Once a week the app sends account ids from its index (in lower case), with the time each was first stored, to Atlassian through the Forge personal data reporting API. On a site with many accounts one weekly run sends part of them and the next run continues where it stopped. Accounts already known to be closed are not sent again.
4. Answers from the app's Rovo agent, which can include account ids and field values, are shown in Atlassian Rovo. The app does not store Rovo conversations; Atlassian, not the app, handles them.
5. The app writes technical log lines to Atlassian's Forge logs for the installation, for example issue ids and the status of a failed request with a short part of the error message the other service returned. The app removes text that looks like an account id or an email address from these lines; other text in them is not filtered.
6. The app does not send data to any server run by Macrobay or by any other party besides Atlassian.

## Who can see it

1. People who can open the app's panel on a Jira issue can see that issue's records. The app does not add its own check on who can open the panel.
2. Before the Rovo agent answers, the app asks Jira which of the issues the asking person can browse and leaves the others out of the answer.
3. Jira administrators can open the anchor settings page, which shows the account id of the administrator who last saved it.
4. A person who exports an evidence bundle receives a JSON file with the records of that issue (including the account ids and field values in them), the site address and the project's anchors (issue ids, entry numbers and fingerprints of the project's other issues, without their content). What happens to that file afterwards is up to that person and their organisation.

## Personal data reporting and closed accounts

1. Once a week the app reports account ids from its index to Atlassian, as described above. Installations that have not been upgraded to the version with the personal data reporting permission do not report.
2. When Atlassian reports an account as closed, the app looks up the issues where its index lists that account. In those issues it takes every record that names the account, either as the person who made the change or as an old or new value that is that account id or a list made only of account ids that includes it (in any field), and removes who made the change and all field values of that record. Records in issues that the index does not list for the account are not found this way. Each such record keeps its number, kind, times, ids and fingerprint, is shown as "removed after account closure", and the removal is written as a new record in the same chain. The administrator account id on the settings page is cleared if it is that account. On a large site the removal can take more than one weekly run.
3. Atlassian states that its hosted storage keeps soft-deleted copies of data an app removes, for its retention period; whether that applies to records the app overwrites was not confirmed.
4. The removal does not reach: names or mentions inside text field values; field values that carry only a name; display names stored by earlier versions in records that do not also carry that account's id; evidence bundles that were already exported; Rovo conversations; anchor pages.
5. For an account reported "updated", Atlassian's user privacy guide (https://developer.atlassian.com/platform/forge/user-privacy-guidelines/) says the app's copy of that person's data "has been invalidated" and that apps "must erase or refresh" it. This app does neither: it does not rewrite past records. What stays is the display names that earlier versions of the app stored next to account ids, field values that carry only a name, and names people typed into text fields.
6. There is no separate way to ask the app to remove data for an account that is still open.

## Retention

Records are kept while the app is installed. The digests of closed accounts are never deleted by the app. The app does not delete its stored data when it is uninstalled. Atlassian states that the data of an uninstalled app is soft-deleted and kept for the rest of its retention period, and that it can be reconnected to a new installation if requested within 21 days. Anchor pages in Confluence are ordinary pages of the customer's site and stay until someone deletes them.

## Contact

Macrobay — contact@macrobay.kr
