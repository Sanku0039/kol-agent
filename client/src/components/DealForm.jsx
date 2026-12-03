import React, { useMemo, useRef, useState } from 'react';
import Modal from './Modal';
import { api } from '../api/client';
import { useToast } from './Toast';

const CURRENCY = { PK: 'PKR', IN: 'INR', BD: 'BDT' };
const today = () => new Date().toISOString().slice(0, 10);

/** Server error codes → a sentence the operator can act on. */
export function dealErrorText(e, t) {
  const known = ['APP_ID_REQUIRED', 'APP_ID_TAKEN', 'BAD_PREPAY', 'CREATOR_NOT_FOUND', 'NO_APP_ID_COLUMN', 'NO_WEEKS_COLUMN', 'EMPTY_FILE'];
  return known.includes(e?.code) ? t(`deals.err_${e.code.toLowerCase()}`) : (e?.message || t('common.error_generic'));
}

// A deal entered by hand when it is agreed: which creator, the cooperation
// APP ID (what the weekly backend export is matched on), the date and the
// prepay. The currency follows the creator's country.
export default function DealForm({ creators, presetChannelId, note, onClose, onSaved, t }) {
  const toast = useToast();
  const firstRef = useRef(null);
  const preset = creators.find(c => c.channel_id === presetChannelId) || null;
  const [query, setQuery] = useState(preset?.channel_name || '');
  const [form, setForm] = useState({ app_id: '', deal_date: today(), prepay: '' });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  // Channel names can repeat across countries; the label carries the country.
  const options = useMemo(() => creators.map(c => ({ ...c, label: `${c.channel_name} · ${c.country || '-'}` })), [creators]);
  const picked = preset || options.find(o => o.label === query || o.channel_name === query) || null;
  const currency = CURRENCY[picked?.country] || 'PKR';

  async function save(e) {
    e.preventDefault();
    if (!picked) { setError(t('deals.form_pick_creator')); return; }
    setSaving(true);
    setError('');
    try {
      await api.createDeal({ channel_id: picked.channel_id, app_id: form.app_id, deal_date: form.deal_date, prepay: form.prepay });
      toast.success(t('deals.form_saved'));
      await onSaved?.();
      onClose();
    } catch (err) {
      setError(dealErrorText(err, t));
    }
    setSaving(false);
  }

  return (
    <Modal onClose={onClose} labelledBy="deal-form-title" initialFocusRef={firstRef} style={{ maxWidth: 520 }}>
      <form onSubmit={save}>
        <div className="modal-header">
          <h3 id="deal-form-title">{t('deals.form_title')}</h3>
          <button type="button" className="btn-icon" onClick={onClose} aria-label={t('common.close')} title={t('common.close')}>✕</button>
        </div>
        <div className="modal-body">
          {note && <p className="section-hint">{note}</p>}
          <div className="form-group">
            <label className="form-label" htmlFor="deal-creator">{t('deals.form_creator')}</label>
            {preset ? (
              <input id="deal-creator" className="form-input" value={`${preset.channel_name} · ${preset.country || '-'}`} readOnly />
            ) : (
              <>
                <input id="deal-creator" ref={firstRef} className="form-input" list="deal-creator-list" value={query}
                  onChange={e => { setQuery(e.target.value); setError(''); }} autoComplete="off" />
                <datalist id="deal-creator-list">
                  {options.map(o => <option key={o.channel_id} value={o.label} />)}
                </datalist>
                <p className="section-hint" style={{ margin: '4px 0 0' }}>{t('deals.form_creator_hint')}</p>
              </>
            )}
          </div>
          <div className="form-row">
            <div className="form-group">
              <label className="form-label" htmlFor="deal-app-id">{t('deals.form_app_id')}</label>
              <input id="deal-app-id" ref={preset ? firstRef : undefined} className="form-input num" value={form.app_id} required
                onChange={e => setForm(f => ({ ...f, app_id: e.target.value }))} />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="deal-date">{t('deals.form_date')}</label>
              <input id="deal-date" className="form-input" type="date" value={form.deal_date} required
                onChange={e => setForm(f => ({ ...f, deal_date: e.target.value }))} />
            </div>
          </div>
          <div className="form-group" style={{ marginBottom: 0 }}>
            <label className="form-label" htmlFor="deal-prepay">{t('deals.form_prepay', { currency })}</label>
            <input id="deal-prepay" className="form-input num" type="number" min="0" step="any" value={form.prepay} required
              onChange={e => setForm(f => ({ ...f, prepay: e.target.value }))} style={{ maxWidth: 200 }} />
          </div>
          {error && <p role="alert" style={{ color: 'var(--danger)', fontSize: 12, marginTop: 10 }}>✕ {error}</p>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? t('common.loading') : t('deals.form_save')}</button>
        </div>
      </form>
    </Modal>
  );
}
