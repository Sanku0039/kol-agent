import React from 'react';

// KOL Agent mark: a saffron tile with a play triangle (YouTube creators) and
// a signal arc (the agent reaching out). Sized in em so the surrounding
// .sidebar-logo span / .auth-logo-icon font-size sets its size.
export default function BrandIcon() {
  return (
    <svg width="1em" height="1em" viewBox="0 0 32 32" aria-hidden="true" style={{ display: 'block' }}>
      <rect width="32" height="32" rx="9" fill="var(--saffron)" />
      <path d="M12.5 10.5v11l9-5.5z" fill="var(--on-accent)" />
      <path d="M21.5 6.5a6 6 0 0 1 4 4" stroke="var(--sidebar-bg)" strokeWidth="2.2" fill="none" strokeLinecap="round" />
    </svg>
  );
}
