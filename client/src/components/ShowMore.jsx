import React, { useEffect, useState } from 'react';

// Long lists (1,400 creators, 800 sent emails) render a page at a time:
// drawing every row at once made the page freeze for half a second on open
// and on every filter change. `resetKey` goes back to the first page when
// the filter behind the list changes.
export function useShown(list, step, resetKey) {
  const [limit, setLimit] = useState(step);
  useEffect(() => { setLimit(step); }, [resetKey, step]);
  return {
    shown: list.length > limit ? list.slice(0, limit) : list,
    more: () => setLimit(l => l + step),
    all: () => setLimit(Infinity),
    rest: Math.max(0, list.length - limit),
    total: list.length,
    step,
  };
}

export default function ShowMore({ page, t, style }) {
  if (!page.rest) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '12px 16px', ...style }}>
      <span className="num" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        {t('common.shown_of', { shown: page.shown.length.toLocaleString('en-US'), total: page.total.toLocaleString('en-US') })}
      </span>
      <button type="button" className="btn btn-secondary btn-sm" onClick={page.more}>
        {t('common.show_more', { count: Math.min(page.step, page.rest) })}
      </button>
      <button type="button" className="btn btn-secondary btn-sm" onClick={page.all}>{t('common.show_all')}</button>
    </div>
  );
}
