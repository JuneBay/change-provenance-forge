// All checks happen in the resolver (src/admin.ts); this page only shows and sends values.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, DynamicTable, Heading, Label, SectionMessage, Select, Spinner, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

const NO_SPACE = { label: 'None — keep anchors in app storage only', value: '' };

const head = {
  cells: [
    { key: 'project', content: 'Project' },
    { key: 'when', content: 'Last anchor (UTC)' },
    { key: 'issues', content: 'Issues' },
    { key: 'page', content: 'Confluence page id' },
  ],
};

function utc(ms) {
  return ms == null ? '—' : new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function App() {
  const [view, setView] = useState(null);
  const [projects, setProjects] = useState([]);
  const [space, setSpace] = useState(NO_SPACE);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const v = await invoke('load');
    if (v.ok === false) {
      setMessage(v);
      return;
    }
    setView(v);
    setProjects(v.projects.filter((p) => v.settings.projects.includes(p.key)).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key })));
    const s = v.spaces.find((x) => x.id === v.settings.spaceId);
    setSpace(s ? { label: `${s.name} (${s.key})`, value: s.id } : NO_SPACE);
  };

  useEffect(() => {
    load().catch((e) => setMessage({ ok: false, summary: String(e) }));
  }, []);

  if (!view) return message ? <SectionMessage appearance="error"><Text>{message.summary}</Text></SectionMessage> : <Spinner />;

  // "Take an anchor now" runs on the saved settings, so it waits until a changed selection is saved.
  const savedProjects = [...view.settings.projects].sort().join(',');
  const shownProjects = projects.map((p) => p.value).sort().join(',');
  const unsaved = savedProjects !== shownProjects || (view.settings.spaceId ?? '') !== space.value;

  const projectOptions = view.projects.map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }));
  const spaceOptions = [NO_SPACE, ...view.spaces.map((s) => ({ label: `${s.name} (${s.key})`, value: s.id }))];

  const act = async (fn) => {
    setBusy(true);
    try {
      const r = await fn();
      setMessage(r);
      await load();
    } catch (e) {
      setMessage({ ok: false, summary: String(e) });
    } finally {
      setBusy(false);
    }
  };

  const rows = view.last.map((l) => ({
    key: l.projectKey,
    cells: [
      { key: 'project', content: l.projectKey },
      { key: 'when', content: utc(l.createdAt) },
      { key: 'issues', content: l.issues },
      { key: 'page', content: l.pageId ?? '—' },
    ],
  }));

  return (
    <Stack space="space.200">
      <Heading as="h2">Daily anchors</Heading>
      <Text>
        Once a day the app records the current end of every change record in the selected projects. With a Confluence space selected,
        each anchor is also added as a new version of one page per project, so earlier anchors stay readable in the page history.
      </Text>
      <Stack space="space.100">
        <Label labelFor="projects">Projects (up to {view.maxProjects})</Label>
        <Select inputId="projects" isMulti options={projectOptions} value={projects} onChange={(v) => setProjects(v ?? [])} />
        <Label labelFor="space">Confluence space for anchor pages</Label>
        <Select inputId="space" options={spaceOptions} value={space} onChange={(v) => setSpace(v ?? NO_SPACE)} />
      </Stack>
      <Stack space="space.100">
        <Button appearance="primary" isDisabled={busy} onClick={() => act(() => invoke('save', { projects: projects.map((p) => p.value), spaceId: space.value }))}>
          Save
        </Button>
        <Button isDisabled={busy || unsaved} onClick={() => act(() => invoke('runNow'))}>
          Take an anchor now
        </Button>
        {unsaved && <Text>The selection above is not saved yet. Save it first: an anchor uses the saved projects and space. A saved project or space that no longer appears in the lists is dropped when you save.</Text>}
      </Stack>
      {message && (
        <SectionMessage appearance={message.ok ? 'success' : 'error'}>
          <Text>{message.summary}</Text>
        </SectionMessage>
      )}
      <DynamicTable head={head} rows={rows} emptyView="No projects selected" />
      {view.settings.updatedAt && <Text>Last saved {utc(view.settings.updatedAt)} by account {view.settings.updatedBy ?? 'unknown'}.</Text>}
    </Stack>
  );
}

ForgeReconciler.render(<App />);
