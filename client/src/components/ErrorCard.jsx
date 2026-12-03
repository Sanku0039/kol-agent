// A failed load, said plainly, with a way to try again.
import React from 'react';
import { useI18n } from '../i18n';

export default function ErrorCard({ error, onRetry }) {
  const { t } = useI18n();
  return (
    <div className="card error-card" role="alert">
      <h3 className="section-title" style={{ color: 'var(--danger)' }}>{t('common.error_title')}</h3>
      <p style={{ margin: '0 0 12px' }}>{error?.message || t('common.error_generic')}</p>
      {onRetry && <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>{t('common.retry')}</button>}
    </div>
  );
}
