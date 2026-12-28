import React, { useRef, useState } from 'react';
import { api } from '../api.js';

// Phone photos run 3-12 MB. 1600px is plenty to read a card and uploads quickly on show Wi-Fi.
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return { mediaType: 'image/jpeg', data: canvas.toDataURL('image/jpeg', 0.85).split(',')[1] };
  } catch {
    throw new Error('That photo could not be opened. Take it again.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Camera button. Calls onResult({ contact, existing }). If the connection drops, the photo is
// kept so the rep can send it again without asking for the card back.
export function ScanCardButton({ onResult, className = 'primary' }) {
  const input = useRef(null);
  const [photo, setPhoto] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const send = async (p) => {
    setBusy(true);
    setErr('');
    try {
      const res = await api.scanContact(p);
      setPhoto(null);
      onResult(res);
    } catch (e) {
      // No status = never reached the server; 502/504 = worth another go with the same photo.
      const retry = !e?.status || e.status >= 502;
      setPhoto(retry && e?.status !== 503 ? p : null);
      setErr(e?.status ? e.detail || e.message : 'No connection. Your photo is kept.');
    } finally {
      setBusy(false);
    }
  };

  const picked = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      await send(await shrink(file));
    } catch (x) {
      setErr(x.message);
    }
  };

  return (
    <div className="scan">
      <input ref={input} type="file" accept="image/*" capture="environment" hidden onChange={picked} />
      <button type="button" className={className} disabled={busy} onClick={() => input.current.click()}>
        {busy ? 'Reading card…' : 'Scan card'}
      </button>
      {err && (
        <div className="err" role="alert">
          {err}{' '}
          {photo && !busy && (
            <button type="button" className="link" onClick={() => send(photo)}>
              Try again
            </button>
          )}
        </div>
      )}
    </div>
  );
}
