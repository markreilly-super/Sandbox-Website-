// ─────────────────────────────────────────────────────────────────────────────
// Currency — one source for every scenario.
//
// The code lives in Account Settings (localStorage `super_currency`), the same
// place the environment, API version and shopper details are set. Pages read it
// here rather than hardcoding GBP, and App.js stamps it on every backend call
// as X-Currency so the Flask side does not need it in each request body.
//
// Read at module load, like the other settings: Account Settings is the only
// place it changes, and pages are mounted fresh after it does.
// ─────────────────────────────────────────────────────────────────────────────

export const CURRENCIES = [
  { code: 'GBP', symbol: '£', label: 'GBP — Pound sterling' },
  { code: 'EUR', symbol: '€', label: 'EUR — Euro' },
  { code: 'USD', symbol: '$', label: 'USD — US dollar' },
];

export const DEFAULT_CURRENCY = 'GBP';

export const getCurrency = () => {
  try {
    const stored = localStorage.getItem('super_currency');
    return CURRENCIES.some(c => c.code === stored) ? stored : DEFAULT_CURRENCY;
  } catch (e) {
    return DEFAULT_CURRENCY;
  }
};

export const setCurrency = (code) => {
  try { localStorage.setItem('super_currency', code); } catch (e) { /* ignore */ }
};

export const currencySymbol = (code) =>
  (CURRENCIES.find(c => c.code === (code || getCurrency())) || CURRENCIES[0]).symbol;

// Minor units -> a display string in the selected currency. Intl throws on a
// code it does not know, so an unexpected one falls back to "12.34 XXX".
export const money = (minor, code) => {
  const currency = code || getCurrency();
  try {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency })
      .format((Number(minor) || 0) / 100);
  } catch (e) {
    return `${((Number(minor) || 0) / 100).toFixed(2)} ${currency}`.trim();
  }
};
