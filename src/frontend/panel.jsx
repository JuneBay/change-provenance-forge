import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, CodeBlock, DynamicTable, Lozenge, SectionMessage, Spinner, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

const head = {
  cells: [
    { key: 'seq', content: '#' },
    { key: 'at', content: 'When (UTC)' },
    { key: 'who', content: 'Account' },
    { key: 'what', content: 'Change' },
    { key: 'src', content: 'Recorded' },
  ],
};

function utc(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function describe(changes) {
  if (!changes.length) return '—';
  return changes.map((c) => `${c.field}: ${c.fromString ?? c.from ?? '∅'} → ${c.toString ?? c.to ?? '∅'}`).join('; ');
}

function App() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [bundle, setBundle] = useState(null);
  const [actionError, setActionError] = useState(null);

  const load = () => invoke('status').then(setStatus);
  useEffect(() => {
    load().catch((e) => setError(String(e)));
  }, []);

  // Buttons: always re-enabled, and a failure is shown instead of leaving the panel stuck.
  const act = async (fn) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (e) {
      setActionError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!status) return <Spinner />;

  const v = status.verify;
  const a = status.anchor;
  const r = status.reconcile;
  const ap = a.problems[0];
  const anchorText = !a.checked
    ? 'Anchor not checked (project unknown).'
    : ap
      ? `Does not match the anchor taken ${utc(a.createdAt)} UTC${ap.seq ? ` at entry ${ap.seq}` : ''}: the record was changed after that anchor.`
      : a.covers
        ? `Matches the latest anchor (${utc(a.createdAt)} UTC, root ${a.root.slice(0, 12)}…).`
        : a.createdAt
          ? `Not yet covered by an anchor (latest ${utc(a.createdAt)} UTC).`
          : 'No anchor taken for this project yet.';
  const removed = v.redacted ?? [];
  const records = [...new Set((v.redactions ?? []).map((x) => x.record))];
  const rows = [...status.lastEntries].reverse().map((e) => ({
    key: String(e.seq),
    cells: [
      { key: 'seq', content: e.seq },
      { key: 'at', content: utc(e.eventAt) },
      { key: 'who', content: e.redacted ? '—' : (e.actor ?? '—') },
      {
        key: 'what',
        content: e.redacted
          ? `${e.kind}: removed after account closure`
          : e.redaction
            ? `${e.kind}: entry ${e.redaction.entries.map((x) => x.seq).join(', ')} removed after account closure`
            : `${e.kind}: ${describe(e.changes)}`,
      },
      { key: 'src', content: e.source === 'event' ? 'live' : e.source === 'app' ? 'by this app' : 'from Jira history' },
    ],
  }));

  return (
    <Stack space="space.200">
      <Stack space="space.100">
        {!v.ok ? (
          <Lozenge appearance="removed">Broken at entry {v.brokenAt}</Lozenge>
        ) : ap ? (
          <Lozenge appearance="removed">Changed after anchor</Lozenge>
        ) : (
          <Lozenge appearance="success">Record intact · {v.entries} {v.entries === 1 ? 'entry' : 'entries'}</Lozenge>
        )}
        {!v.ok && <Text>{v.reasonText}</Text>}
        {removed.length > 0 && (
          <Text>
            {removed.length} {removed.length === 1 ? 'entry' : 'entries'} removed after account closure (entry {removed.join(', ')}). The removed content cannot be checked; the fields kept are checked only against the redaction record{records.length ? ` (entry ${records.join(', ')})` : ''}, and a redaction record written by someone with access to the app storage cannot be told apart from a real one.
          </Text>
        )}
        <Text>{anchorText}</Text>
        <Text>Checked {utc(status.checkedAt)} UTC. New changes can take up to a few minutes to arrive.</Text>
        <Text>
          Compared with Jira history: {r.matched} match · {r.notWitnessed.length} not recorded live · {r.differs.length} differ · {r.missingFromJira.length} missing from Jira
          {r.redacted ? ` · ${r.redacted} removed after account closure` : ''}
        </Text>
      </Stack>
      <Stack space="space.100">
        <Button isDisabled={busy} onClick={() => act(load)}>
          Refresh
        </Button>
        {r.notWitnessed.length > 0 && (
          <Button isDisabled={busy} onClick={() => act(async () => { await invoke('backfill'); await load(); })}>
            Fill in {r.notWitnessed.length} change(s) from Jira history
          </Button>
        )}
        <Button isDisabled={busy} onClick={() => act(async () => setBundle(await invoke('exportBundle')))}>
          Export evidence bundle
        </Button>
      </Stack>
      {actionError && (
        <SectionMessage appearance="error">
          <Text>That did not work: {actionError}. Press Refresh to see what is recorded now.</Text>
        </SectionMessage>
      )}
      {bundle && (
        <Stack space="space.100">
          <Text>
            Evidence bundle for this issue ({Math.ceil(bundle.json.length / 1024)} KB). Copy it and save it as {bundle.fileName}, then run: node verify-bundle.mjs {bundle.fileName}
          </Text>
          <CodeBlock language="json" text={bundle.json} />
        </Stack>
      )}
      <DynamicTable head={head} rows={rows} emptyView="No changes recorded yet" />
    </Stack>
  );
}

ForgeReconciler.render(<App />);
