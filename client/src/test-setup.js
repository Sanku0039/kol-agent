import '@testing-library/jest-dom/vitest';

// Tests assert on English copy; the app itself defaults to Chinese.
localStorage.setItem('kol_agent_lang', 'en');
