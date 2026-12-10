// Where the reply numbers on this page come from: the old mailbox's records
// (confirmed by the operator) and what our own reply sync read. Both count.
import React from 'react';

export default function ReplySources({ sources, t }) {
  if (!sources?.counts) return null;
  const c = sources.counts;
  return (
    <p className="section-hint">
      {t('reply_sources.line', { legacy: c.legacy_mailbox || 0, synced: c.synced || 0 })}
      {c.awaiting_sync > 0 && ` ${t('reply_sources.awaiting', { count: c.awaiting_sync })}`}
      {c.legacy_mailbox > 0 && ` ${t('reply_sources.drop', { date: sources.compare_before })}`}
    </p>
  );
}
