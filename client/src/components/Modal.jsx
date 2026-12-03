// One dialog at a time: closes on Esc or a click on the backdrop, keeps
// Tab inside, and gives focus back to whatever opened it.
import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function Modal({ onClose, labelledBy, initialFocusRef, style, children }) {
  const boxRef = useRef(null);

  useEffect(() => {
    const opener = document.activeElement;
    const first = initialFocusRef?.current || boxRef.current?.querySelector(FOCUSABLE);
    first?.focus();
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); onClose?.(); return; }
      if (e.key !== 'Tab' || !boxRef.current) return;
      const els = [...boxRef.current.querySelectorAll(FOCUSABLE)];
      if (!els.length) return;
      const [a, z] = [els[0], els[els.length - 1]];
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (opener && typeof opener.focus === 'function') opener.focus();
    };
  }, [onClose, initialFocusRef]);

  return createPortal(
    <div className="modal-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div ref={boxRef} className="modal" role="dialog" aria-modal="true" aria-labelledby={labelledBy} style={style}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
