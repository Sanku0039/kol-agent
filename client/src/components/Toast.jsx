// Short notices in the corner: success, error, info. Errors stay longer.
import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';

const ToastContext = createContext(null);

export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id) => setItems(list => list.filter(x => x.id !== id)), []);
  const push = useCallback((kind, text) => {
    const id = nextId.current++;
    setItems(list => [...list.slice(-3), { id, kind, text: String(text ?? '') }]);
    setTimeout(() => dismiss(id), kind === 'error' ? 8000 : 4000);
  }, [dismiss]);

  const api = useMemo(() => ({
    success: (text) => push('success', text),
    error: (text) => push('error', text),
    info: (text) => push('info', text),
  }), [push]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-stack" aria-live="polite">
        {items.map(x => (
          <div key={x.id} className={`toast ${x.kind}`} role={x.kind === 'error' ? 'alert' : 'status'}>
            <span className="toast-text">{x.text}</span>
            <button type="button" className="btn-icon" aria-label="Close" title="Close" onClick={() => dismiss(x.id)}>×</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

const silent = { success: () => {}, error: () => {}, info: () => {} };
export const useToast = () => useContext(ToastContext) || silent;
