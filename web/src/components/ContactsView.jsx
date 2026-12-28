import React, { useState } from 'react';
import { api } from '../api.js';
import { ScanCardButton } from './ScanCardButton.jsx';

const EVENT_KEY = 'baci.contactEvent';
const readEvent = () => {
  try {
    return localStorage.getItem(EVENT_KEY) || 'Atlanta Market 2027';
  } catch {
    return 'Atlanta Market 2027';
  }
};

const ROWS = [
  ['company', 'Company', 'organization'],
  ['contactName', 'Contact name', 'name'],
  ['title', 'Title', 'organization-title'],
  ['email', 'Email', 'email', 'email'],
  ['phone', 'Phone', 'tel', 'tel'],
  ['website', 'Website', 'url'],
  ['address1', 'Street address', 'address-line1'],
  ['address2', 'Suite', 'address-line2'],
  ['city', 'City', 'address-level2'],
  ['province', 'State', 'address-level1'],
  ['zip', 'ZIP', 'postal-code'],
  ['country', 'Country (US, CA)', 'country'],
  ['notes', 'Notes', 'off'],
];
const blank = () => Object.fromEntries(ROWS.map(([k]) => [k, '']));

// Contacts met at a show: scan the card, check it, save it to Shopify.
export function ContactsView() {
  const [event, setEvent] = useState(readEvent);
  const [form, setForm] = useState(null);
  const [existing, setExisting] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState([]);

  const changeEvent = (v) => {
    setEvent(v);
    try {
      localStorage.setItem(EVENT_KEY, v);
    } catch {
      /* private browsing */
    }
  };
  const open = (contact, found) => {
    setForm({ ...blank(), ...contact });
    setExisting(found || null);
    setErr('');
  };
  const close = () => {
    setForm(null);
    setExisting(null);
    setErr('');
  };

  const save = async (e) => {
    e.preventDefault();
    if (!form.email.trim() && !form.phone.trim()) return setErr('Add an email or a phone number.');
    setBusy(true);
    setErr('');
    try {
      const res = await api.saveContact({ ...form, event });
      setSaved((list) => [
        { id: `${res.customer.id}-${list.length}`, name: form.company || form.contactName || form.email || form.phone, existed: res.existed, warnings: res.warnings || [] },
        ...list,
      ]);
      close();
    } catch (x) {
      setErr(x?.status ? x.detail || x.message : 'No connection. Nothing was saved. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="contacts">
      {!form ? (
        <>
          <label className="contact-field">
            Event
            <input value={event} onChange={(e) => changeEvent(e.target.value)} />
          </label>
          <ScanCardButton onResult={(r) => open(r.contact, r.existing)} />
          <button type="button" className="link" onClick={() => open({})}>
            Type it in
          </button>
        </>
      ) : (
        <form className="contact-form" onSubmit={save} noValidate>
          <strong>Check the details</strong>
          {existing && (
            <div className="contact-existing">
              Already a customer: {existing.name || existing.email}. Saving only adds the event.
            </div>
          )}
          {ROWS.map(([k, label, auto, type]) => (
            <label key={k} className={`contact-field f-${k}`}>
              {label}
              <input type={type || 'text'} autoComplete={auto} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
            </label>
          ))}
          {err && <div className="err" role="alert">{err}</div>}
          <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save contact'}</button>
          <button type="button" className="link" onClick={close}>Cancel</button>
        </form>
      )}

      {saved.length > 0 && (
        <div className="contact-saved">
          <strong>Saved now · {saved.length}</strong>
          {saved.map((s) => (
            <div key={s.id} className="contact-saved-row">
              {s.name} {s.existed && <span className="badge ready">Already a customer</span>}
              {s.warnings.map((w) => <div key={w} className="muted small">{w}</div>)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
