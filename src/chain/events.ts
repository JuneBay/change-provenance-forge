import { normalizeChanges } from './entry';
import type { EntryDraft, EntryKind } from './types';

/** The fields of a Forge Jira product event the app reads; all but eventType may be missing. */
export interface ForgeJiraEvent {
  eventType: string;
  timestamp?: string | number;
  atlassianId?: string;
  selfGenerated?: boolean;
  issue?: { id?: string | number; key?: string };
  changelog?: { id?: string | number; items?: unknown[] } | null;
  comment?: { id?: string | number };
  attachment?: { id?: string | number };
  worklog?: { id?: string | number };
}

const KIND: Record<string, EntryKind> = {
  'avi:jira:created:issue': 'issue_created',
  'avi:jira:updated:issue': 'issue_updated',
  'avi:jira:deleted:issue': 'issue_deleted',
  'avi:jira:commented:issue': 'comment_written',
  'avi:jira:deleted:comment': 'comment_deleted',
  'avi:jira:created:attachment': 'attachment_created',
  'avi:jira:deleted:attachment': 'attachment_deleted',
  'avi:jira:created:worklog': 'worklog_created',
  'avi:jira:updated:worklog': 'worklog_updated',
  'avi:jira:deleted:worklog': 'worklog_deleted',
};

export const SUPPORTED_EVENTS = Object.keys(KIND);

export function issueIdOf(ev: ForgeJiraEvent): string | null {
  const id = ev.issue?.id;
  return id === undefined || id === null ? null : String(id);
}

/** Map a Forge Jira product event to a draft entry; null for an event the app does not record. */
export function draftFromEvent(ev: ForgeJiraEvent, fallbackNow: number): EntryDraft | null {
  const kind = KIND[ev.eventType];
  if (!kind) return null;
  const ts = Number(ev.timestamp);
  const eventAt = Number.isSafeInteger(ts) && ts > 0 ? ts : fallbackNow;
  const changelogId = ev.changelog?.id !== undefined && ev.changelog?.id !== null ? String(ev.changelog.id) : null;
  const ref = ev.comment?.id ?? ev.attachment?.id ?? ev.worklog?.id;
  const refId = ref === undefined || ref === null ? null : String(ref);

  // Duplicate deliveries of the same change share this key.
  // Issue updates use the changelog id (same key the reconciler uses, so a
  // change learned by reconciliation is not appended again when its late event arrives).
  // Comment edits have no changelog id; eventAt keeps separate edits apart.
  const dedupeKey = changelogId
    ? `cl.${changelogId}`
    : `ev.${ev.eventType.replace(/[^a-z]/gi, '.')}.${refId ?? 'issue'}.${eventAt}`;

  return {
    kind,
    source: 'event',
    eventAt,
    actor: ev.atlassianId ?? null,
    changelogId,
    refId,
    changes: normalizeChanges(ev.changelog?.items),
    dedupeKey,
  };
}
