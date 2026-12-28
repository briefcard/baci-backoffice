import React, { useMemo } from 'react';
import qrcode from 'qrcode-generator';
import { money } from '../domain.js';

// Shopify's own checkout link for one draft order, as a code the buyer scans with their phone.
// Card details go from their phone to Shopify and never touch this app.
export function PayCode({ d, currency, onClose }) {
  const { n, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(d.invoiceUrl);
    qr.make();
    const size = qr.getModuleCount();
    let p = '';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (qr.isDark(y, x)) p += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { n: size + 8, path: p };
  }, [d.invoiceUrl]);

  return (
    <div className="cart-overlay" onClick={onClose}>
      <div className="pay-code" role="dialog" aria-label="Payment code" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="x" aria-label="Close" onClick={onClose}>✕</button>
        <strong>{d.customer || d.name}</strong>
        <div className="pay-code-amt">{money(d.dueNow, currency)}</div>
        <svg viewBox={`0 0 ${n} ${n}`} role="img" aria-label="Scan to pay" shapeRendering="crispEdges">
          <rect width={n} height={n} fill="#fff" />
          <path d={path} fill="#000" />
        </svg>
        <div>{d.type === 'deposit' ? 'Scan to pay the deposit' : 'Scan to pay'}</div>
      </div>
    </div>
  );
}

// Only when Shopify's link charges exactly what is due. An older backorder draft whose deposit
// is not on its own invoice would charge the FULL total, so it gets no code.
export const canShowPayCode = (d) =>
  !d.completed && !!d.invoiceUrl && d.dueNow > 0 && Math.round(d.dueNow * 100) === Math.round(d.total * 100);
