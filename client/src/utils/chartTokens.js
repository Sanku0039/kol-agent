// recharts needs literal colours; read them from the CSS variables so the
// values still live only in index.css.
const fallback = {
  '--chart-1': '#0f5e5b', '--chart-2': '#e8902a', '--chart-3': '#3f86a6', '--chart-4': '#c2562f',
  '--border': '#ebe1d0', '--text-muted': '#8a7b6a', '--saffron': '#e8902a', '--danger': '#b8432b',
};

export function token(name) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    if (v) return v;
  } catch { /* no DOM (tests) */ }
  return fallback[name] || '#888888';
}

export const tooltipStyle = {
  background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 9, boxShadow: 'var(--shadow)', fontSize: 12,
};
