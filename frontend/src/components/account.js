import React, { useState, useEffect, useRef } from 'react';
import { CURRENCIES, getCurrency, setCurrency, currencySymbol } from '../currency';

// NGROK: set to '' to proxy via React dev server (ngrok mode)
// TO REVERT TO LOCALHOST: change back to 'http://localhost:5000'
const API_BASE = process.env.REACT_APP_BACKEND_URL || '';

/**
 * Listen for postMessage events from the <super-card> / Stripe iframe
 * to capture card details (last4, brand). Also deeply inspect the
 * superCard.submit() result.
 */
(function setupCardDataCapture() {
  // Remove any previously registered listener (survives HMR / module re-execution)
  if (window.__cardMessageListener) {
    window.removeEventListener('message', window.__cardMessageListener);
  }

  const findCardData = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 6) return null;
    const l4 = obj.last4 ?? obj.Last4 ?? obj.last_four ?? obj.lastFour ?? obj.lastFourDigits;
    if (l4 && String(l4).replace(/\D/g, '').length === 4) {
      return { last4: String(l4).replace(/\D/g, ''), brand: (obj.brand || obj.display_brand || obj.network || obj.paymentMethod || obj.cardBrand || '').toUpperCase() };
    }
    if (obj.card?.last4 || obj.card?.lastFour) {
      return { last4: String(obj.card.last4 || obj.card.lastFour), brand: (obj.card.brand || obj.card.display_brand || obj.card.cardBrand || '').toUpperCase() };
    }
    for (const key of Object.keys(obj)) {
      const found = findCardData(obj[key], depth + 1);
      if (found) return found;
    }
    return null;
  };

  // Named listener stored on window so it can be removed on next HMR cycle
  window.__cardMessageListener = (event) => {
    try {
      const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      const cardData = findCardData(data);
      if (cardData?.last4) {
        console.log('[postMessage] Captured card data:', cardData);
        window.__stripeCardData = cardData;
      }
    } catch (e) { /* not JSON or not relevant */ }
  };

  window.addEventListener('message', window.__cardMessageListener);
})();

const AccountPage = () => {
  const [sessionToken, setSessionToken] = useState(null);
  const [currentPaymentMethodId, setCurrentPaymentMethodId] = useState(null);
  const [isSdkReady, setIsSdkReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');

  // Environment selection (test / staging) - initialised first so other state can read it
  const [environment] = useState(() => {
    return localStorage.getItem('super_environment') || 'test';
  });

  const [apiVersion, setApiVersion] = useState(() => {
    return localStorage.getItem('super_api_version') || '2026-04-01';
  });

  // Currency for every scenario. Pages read it from ../currency at mount and
  // App.js stamps it on each backend call, so changing it here changes the
  // `currency` attribute on the components and the amount the backend sends.
  const [currency, setCurrencyState] = useState(getCurrency);
  const [currencySaved, setCurrencySaved] = useState(false);

  const [custList, setCustList] = useState([]);
  const [custPage, setCustPage] = useState(1);
  const [custPageInfo, setCustPageInfo] = useState(null);
  const [custListLoading, setCustListLoading] = useState(false);
  const [custListError, setCustListError] = useState('');
  const [custFilter, setCustFilter] = useState('ALL');
  const [custShowAll, setCustShowAll] = useState(false);
  const [custSearch, setCustSearch] = useState('');

  const [creditPopup, setCreditPopup] = useState(() => {
    return localStorage.getItem('super_credit_popup') !== 'false';
  });

  // Shopper object sent on /checkout-sessions under 2026-08-01. These mirror the
  // backend's own defaults so the fields show what is actually being sent rather
  // than sitting empty; saving an empty field is a deliberate clear, and the
  // backend omits that field rather than substituting the default back in.
  const [shopper, setShopper] = useState(() => ({
    phone: localStorage.getItem('super_shopper_phone') ?? '+4407462753524',
    email: localStorage.getItem('super_shopper_email') ?? 'shopper@example.com',
  }));
  const [shopperSaved, setShopperSaved] = useState(false);

  // SDK debug logging toggle
  const [debugEnabled, setDebugEnabled] = useState(() => {
    return localStorage.getItem('_debug_') === 'true';
  });

  // Keep-alive: ping /ping every 13 min, max 3 times per activation
  const [keepAliveCount, setKeepAliveCount] = useState(0); // 0 = idle, 1-3 = active
  const keepAliveRef = useRef(null);

  const handleToggleDebug = () => {
    if (debugEnabled) {
      localStorage.removeItem('_debug_');
    } else {
      localStorage.setItem('_debug_', true);
    }
    window.location.reload();
  };

  const handleKeepAlive = () => {
    // If already running, stop and reset
    if (keepAliveRef.current) {
      clearInterval(keepAliveRef.current);
      keepAliveRef.current = null;
      setKeepAliveCount(0);
      return;
    }

    let count = 0;

    const ping = async () => {
      count += 1;
      setKeepAliveCount(count);
      try {
        await fetch(`${API_BASE}/ping`);
        console.log(`[KeepAlive] Ping ${count}/3 sent`);
      } catch (e) {
        console.warn('[KeepAlive] Ping failed:', e);
      }
      if (count >= 3) {
        clearInterval(keepAliveRef.current);
        keepAliveRef.current = null;
        setKeepAliveCount(0);
      }
    };

    // Fire immediately, then every 13 minutes
    ping();
    keepAliveRef.current = setInterval(ping, 13 * 60 * 1000);
  };

  // Customer ID persisted in localStorage per environment
  const [customerId, setCustomerId] = useState(() => {
    const env = localStorage.getItem('super_environment') || 'test';
    return localStorage.getItem(`super_customer_id_${env}`) || null;
  });

  // Saved cards stored in localStorage per environment
  const [savedCards, setSavedCards] = useState(() => {
    const env = localStorage.getItem('super_environment') || 'test';
    const stored = localStorage.getItem(`saved_cards_${env}`);
    return stored ? JSON.parse(stored) : [];
  });

  // Global SDK Configuration
  const [config, setConfig] = useState(() => {
    const saved = localStorage.getItem('sdk_config');
    return saved ? JSON.parse(saved) : {
      paymentMethodsOrder: 'BNPL,CARD,OPEN_BANKING',
      preSelectedPaymentMethod: 'CARD',
      title: 'Secure Checkout',
      amount: 15000,
      hidePostCode: false,
      preferNativeActions: true,
      displayAuth: false,
      payButtonInComponent: false,
    };
  });

  // Custom credentials
  const [customCreds, setCustomCreds] = useState(() => {
    const saved = localStorage.getItem('custom_credentials');
    return saved ? JSON.parse(saved) : { api_key: '', initiator_id: '', brand_id: '', envType: 'test' };
  });
  const [customCredsActive, setCustomCredsActive] = useState(() => {
    return localStorage.getItem('super_environment') === 'custom';
  });
  const [customCredsStatus, setCustomCredsStatus] = useState('');

  // Persist saved cards to localStorage whenever they change (keyed by environment)
  useEffect(() => {
    localStorage.setItem(`saved_cards_${environment}`, JSON.stringify(savedCards));
  }, [savedCards, environment]);

  /**
   * Poll for window.superCard.submit to become available
   */
  useEffect(() => {
    if (!sessionToken) return;
    const check = setInterval(() => {
      if (window.superCard && typeof window.superCard.submit === 'function') {
        setIsSdkReady(true);
        clearInterval(check);
        console.log("superCard SDK ready - submit method available");
      }
    }, 500);
    return () => clearInterval(check);
  }, [sessionToken]);


  // ── Customer browser ─────────────────────────────────────────────────────
  const loadCustomerList = async (page = 1) => {
    setCustListLoading(true);
    setCustListError('');
    try {
      const res = await fetch(`${API_BASE}/customers?page=${page}`);
      const data = await res.json();
      if (!res.ok || !data.items) {
        setCustListError(data.error || data.detail || `HTTP ${res.status}`);
        return;
      }
      setCustList(data.items);
      setCustShowAll(false);
      setCustPageInfo(data.pageInfo || null);
      setCustPage(page);
    } catch (err) {
      setCustListError(err.message);
    } finally {
      setCustListLoading(false);
    }
  };

  // Reset the cap when the view changes, so a new filter starts at the top 5.
  const changeCustFilter = (next) => {
    setCustFilter(next);
    setCustShowAll(false);
  };

  const selectCustomer = (id) => {
    localStorage.setItem(`super_customer_id_${environment}`, id);
    setCustomerId(id);
  };

  // ── Customer list: filter, then show the top 5 so the panel stays usable ──
  const CUSTOMER_PREVIEW_LIMIT = 5;
  const isWalletPaymentMethod = (pm) => {
    const card = pm.card || {};
    // Google Pay sets walletType; Apple Pay arrives as brand "visa_applepay"
    // with a null walletType, so both have to be checked.
    return !!card.walletType || /applepay|googlepay|apple_pay|google_pay/i.test(card.brand || '');
  };
  const filteredCustomers = custList.filter(cu => {
    const pms = cu.paymentMethods || [];
    if (custFilter === 'ENABLED' && !pms.some(pm => pm.type === 'CARD' && pm.status === 'ENABLED')) return false;
    if (custFilter === 'WALLET' && !pms.some(isWalletPaymentMethod)) return false;
    if (custFilter === 'NONE' && pms.length > 0) return false;
    const q = custSearch.trim().toLowerCase();
    if (q && !`${cu.id} ${cu.externalReference || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const visibleCustomers = custShowAll
    ? filteredCustomers
    : filteredCustomers.slice(0, CUSTOMER_PREVIEW_LIMIT);

  const handleCreditPopupChange = (enabled) => {
    localStorage.setItem('super_credit_popup', String(enabled));
    setCreditPopup(enabled);
  };

  const handleSaveShopper = () => {
    localStorage.setItem('super_shopper_phone', shopper.phone.trim());
    localStorage.setItem('super_shopper_email', shopper.email.trim());
    setShopperSaved(true);
    setTimeout(() => setShopperSaved(false), 2000);
  };

  const handleCurrencyChange = (code) => {
    setCurrency(code);
    setCurrencyState(code);
    setCurrencySaved(true);
    setTimeout(() => setCurrencySaved(false), 2000);
  };

  const handleApiVersionChange = async (newVersion) => {
    await fetch(`${API_BASE}/set-api-version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiVersion: newVersion }),
    });
    localStorage.setItem('super_api_version', newVersion);
    setApiVersion(newVersion);
  };

  const handleEnvironmentChange = async (newEnv) => {
    localStorage.setItem('super_environment', newEnv);
    await fetch(`${API_BASE}/set-environment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment: newEnv })
    });
    // Reload so App.js re-loads the correct SDK scripts and state re-initialises from localStorage
    window.location.reload();
  };

  const handleApplyCustomCreds = async () => {
    if (!customCreds.api_key || !customCreds.initiator_id || !customCreds.brand_id) {
      setCustomCredsStatus('error:Please fill in all three fields.');
      return;
    }
    localStorage.setItem('custom_credentials', JSON.stringify(customCreds));
    localStorage.setItem('super_environment', 'custom');
    const res = await fetch(`${API_BASE}/custom-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(customCreds),
    });
    if (res.ok) {
      setCustomCredsActive(true);
      setCustomCredsStatus('success:Custom credentials applied.');
    } else {
      setCustomCredsStatus('error:Failed to apply credentials.');
    }
  };

  const handleClearCustomCreds = async () => {
    localStorage.removeItem('custom_credentials');
    if (localStorage.getItem('super_environment') === 'custom') {
      localStorage.setItem('super_environment', 'test');
    }
    setCustomCreds({ api_key: '', initiator_id: '', brand_id: '', envType: 'test' });
    setCustomCredsActive(false);
    setCustomCredsStatus('');
    await fetch(`${API_BASE}/custom-credentials`, { method: 'DELETE' });
  };

  /**
   * OFF-SESSION WORKFLOW: Customer -> Payment Method -> Setup Intent -> Render super-card
   */
  const handleRegisterCard = async () => {
    setLoading(true);
    setStatusMessage('');
    setIsSdkReady(false);
    window.__stripeCardData = null;    // Reset both variable names before starting fresh
    window.__capturedCardData = null;
    try {
      // Step 1: Create Customer (or reuse existing one)
      let currentCustomerId = customerId;
      if (!currentCustomerId) {
        const custRes = await fetch(`${API_BASE}/customers`, { method: 'POST' });
        const customerData = await custRes.json();
        currentCustomerId = customerData.id;
        setCustomerId(currentCustomerId);
        localStorage.setItem(`super_customer_id_${environment}`, currentCustomerId);
        console.log("Customer created with ID:", currentCustomerId);
      } else {
        console.log("Reusing existing Customer ID:", currentCustomerId);
      }

      // Step 2: Create Payment Method
      const pmRes = await fetch(`${API_BASE}/payment-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId: currentCustomerId })
      });
      const pmData = await pmRes.json();
      setCurrentPaymentMethodId(pmData.id);
      console.log("Payment Method created with ID:", pmData.id);

      // Step 3: Create Setup Intent -> get sessionToken for <super-card>
      const setupRes = await fetch(`${API_BASE}/payment-methods/${pmData.id}/setup-intents`, {
        method: 'POST'
      });
      const setupData = await setupRes.json();
      console.log("Setup Intent Response:", setupData);

      // Step 4: Render <super-card> with the setup intent session token
      setSessionToken(setupData.sessionToken);

    } catch (e) {
      console.error("Card registration workflow failed", e);
      setStatusMessage('Failed to initialize card registration. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  /**
   * Submit card via window.superCard.submit(), then extract card details
   * from the intercepted Stripe API response.
   */
  /**
   * Resolve card details using three layers, in priority order:
   *  1. window.__stripeCardData  – populated by global fetch/XHR interceptor
   *                                 (App.js) or the postMessage listener above.
   *  2. result object            – deep-scan the superCard.submit() return value
   *                                 in case the SDK embeds card info there.
   *  3. GET /payment-methods/:id – ask the Super API; may return card details
   *                                 once the setup intent has been authorised.
   */
  const resolveCardData = async (result, paymentMethodId) => {
    // Helper: recursively hunt for { last4, brand } in any object
    const findCard = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || depth > 8) return null;
      const l4 = obj.last4 ?? obj.Last4 ?? obj.last_four ?? obj.lastFour ?? obj.lastFourDigits;
      if (l4 && String(l4).replace(/\D/g, '').length === 4) {
        return { last4: String(l4).replace(/\D/g, ''), brand: (obj.brand || obj.display_brand || obj.network || obj.paymentMethod || obj.cardBrand || '').toUpperCase() };
      }
      if (obj.card?.last4 || obj.card?.lastFour) {
        return { last4: String(obj.card.last4 || obj.card.lastFour), brand: (obj.card.brand || obj.card.display_brand || obj.card.cardBrand || '').toUpperCase() };
      }
      for (const key of Object.keys(obj)) {
        const hit = findCard(obj[key], depth + 1);
        if (hit) return hit;
      }
      return null;
    };

    // Layer 1 – interceptor / postMessage
    // Check both names: __stripeCardData (current) and __capturedCardData (legacy,
    // may still be populated by a listener registered before an HMR cycle updated it)
    const intercepted = window.__stripeCardData || window.__capturedCardData;
    if (intercepted?.last4) {
      console.log('[resolveCardData] Layer 1 hit – interceptor:', intercepted);
      return intercepted;
    }

    // Layer 2 – deep scan the submit() result
    if (result) {
      const hit = findCard(result);
      if (hit?.last4) {
        console.log('[resolveCardData] Layer 2 hit – result object:', hit);
        return hit;
      }
    }

    // Layer 3 – fetch from Super API
    try {
      console.log('[resolveCardData] Layer 3 – fetching GET /payment-methods/' + paymentMethodId);
      const res = await fetch(`${API_BASE}/payment-methods/${paymentMethodId}`);
      const data = await res.json();
      console.log('[resolveCardData] Super API payment method response:', data);
      const hit = findCard(data);
      if (hit?.last4) {
        console.log('[resolveCardData] Layer 3 hit:', hit);
        return hit;
      }
    } catch (e) {
      console.warn('[resolveCardData] Layer 3 fetch failed:', e);
    }

    // All layers exhausted — fall back to brand captured from Adyen bin lookup
    const fallbackBrand = window.__adyenCardBrand || '';
    console.log('[resolveCardData] No last4 found — using bin lookup brand:', fallbackBrand);
    return { last4: null, brand: fallbackBrand };
  };

  const handleSaveCard = async () => {
    if (!window.superCard || !window.superCard.submit) return;
    setSubmitting(true);
    setStatusMessage('');

    try {
      const result = await window.superCard.submit();
      console.log('superCard.submit() result:', result);

      if (result && result.status === 'FAILURE') {
        setStatusMessage(result.errorMessage || 'Card submission failed. Please try again.');
        setSubmitting(false);
        return;
      }

      // Resolve card details through all three layers
      const cardData = await resolveCardData(result, currentPaymentMethodId);
      console.log('Final resolved card data:', cardData);

      const newCard = {
        id: currentPaymentMethodId,
        last4: cardData.last4 || null,
        brand: cardData.brand || 'CARD',
        status: 'ENABLED',
        addedAt: new Date().toISOString()
      };

      setSavedCards(prev => [...prev, newCard]);
      setStatusMessage(
        cardData.last4
          ? `Card ending ${cardData.last4} saved successfully!`
          : 'Card saved successfully!'
      );
      window.__stripeCardData = null;  // Reset for next card
      window.__capturedCardData = null;
      window.__adyenCardBrand = null;

      // Reset form to allow adding another card
      setSessionToken(null);
      setCurrentPaymentMethodId(null);
      setIsSdkReady(false);

    } catch (err) {
      console.error('handleSaveCard error:', err);
      setStatusMessage('Error saving card. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveCard = (cardId) => {
    setSavedCards(prev => prev.filter(c => c.id !== cardId));
  };

  const getBrandColor = (brand) => {
    const colors = {
      'VISA': '#1A1F71',
      'MASTERCARD': '#EB001B',
      'AMEX': '#006FCF',
      'DISCOVER': '#FF6000',
    };
    return colors[brand] || '#333';
  };

  const getBrandLogo = (brand) => {
    const logos = {
      'VISA': '𝐕𝐈𝐒𝐀',
      'MASTERCARD': '●●',
      'AMEX': 'AMEX',
      'DISCOVER': 'DISC',
    };
    return logos[brand] || brand;
  };

  return (
    <div className="layout-three-col">
      {/* Environment Section */}
      <div style={{ backgroundColor: '#f9f9f9', padding: '25px', borderRadius: '12px', minWidth: '130px' }}>
        <h2 style={{ marginTop: 0, marginBottom: '15px', fontSize: '16px' }}>Environment</h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <button
            onClick={() => environment !== 'test' && handleEnvironmentChange('test')}
            style={{
              padding: '10px', borderRadius: '8px', border: '2px solid',
              borderColor: environment === 'test' ? '#4CAF50' : '#ddd',
              backgroundColor: environment === 'test' ? '#e8f5e9' : '#fff',
              fontWeight: 'bold', cursor: environment === 'test' ? 'default' : 'pointer',
              color: environment === 'test' ? '#2e7d32' : '#555'
            }}
          >
            Test
          </button>
          <button
            onClick={() => environment !== 'staging' && handleEnvironmentChange('staging')}
            style={{
              padding: '10px', borderRadius: '8px', border: '2px solid',
              borderColor: environment === 'staging' ? '#1976d2' : '#ddd',
              backgroundColor: environment === 'staging' ? '#e3f2fd' : '#fff',
              fontWeight: 'bold', cursor: environment === 'staging' ? 'default' : 'pointer',
              color: environment === 'staging' ? '#1565c0' : '#555'
            }}
          >
            Staging
          </button>
          <button
            onClick={() => environment !== 'production' && handleEnvironmentChange('production')}
            style={{
              padding: '10px', borderRadius: '8px', border: '2px solid',
              borderColor: environment === 'production' ? '#b71c1c' : '#ddd',
              backgroundColor: environment === 'production' ? '#ffebee' : '#fff',
              fontWeight: 'bold', cursor: environment === 'production' ? 'default' : 'pointer',
              color: environment === 'production' ? '#b71c1c' : '#555'
            }}
          >
            Production
          </button>
        </div>

        {/* SDK Debug Logs toggle */}
        <div style={{ marginTop: '20px', paddingTop: '16px', borderTop: '1px solid #e0e0e0' }}>
          <p style={{ margin: '0 0 8px', fontSize: '12px', fontWeight: '600', color: '#555' }}>SDK Debug Logs</p>
          <button
            onClick={handleToggleDebug}
            style={{
              width: '100%', padding: '10px', borderRadius: '8px', border: '2px solid',
              borderColor: debugEnabled ? '#f57c00' : '#ddd',
              backgroundColor: debugEnabled ? '#fff3e0' : '#fff',
              fontWeight: 'bold', cursor: 'pointer',
              color: debugEnabled ? '#e65100' : '#555',
              fontSize: '12px',
            }}
          >
            {debugEnabled ? '🟠 Logs On' : '⚪ Logs Off'}
          </button>
        </div>

        {/* Keep-alive ping */}
        <div style={{ marginTop: '20px', paddingTop: '16px', borderTop: '1px solid #e0e0e0' }}>
          <p style={{ margin: '0 0 4px', fontSize: '12px', fontWeight: '600', color: '#555' }}>Keep Server Awake</p>
          <p style={{ margin: '0 0 8px', fontSize: '11px', color: '#999' }}>Pings server every 13 min (3×)</p>
          <button
            onClick={handleKeepAlive}
            style={{
              width: '100%', padding: '10px', borderRadius: '8px', border: '2px solid',
              borderColor: keepAliveCount > 0 ? '#1976d2' : '#ddd',
              backgroundColor: keepAliveCount > 0 ? '#e3f2fd' : '#fff',
              fontWeight: 'bold', cursor: 'pointer',
              color: keepAliveCount > 0 ? '#1565c0' : '#555',
              fontSize: '12px',
            }}
          >
            {keepAliveCount > 0 ? `🔵 Active (${keepAliveCount}/3)` : '⚪ Start'}
          </button>
        </div>
      </div>

      {/* Configuration Section */}
      <div style={{ backgroundColor: '#f9f9f9', padding: '25px', borderRadius: '12px' }}>
        <h2>SDK Settings</h2>
        <label style={labelStyle}>Method Order</label>
        <input
          style={inputStyle}
          placeholder="leave blank to omit the attribute"
          value={config.paymentMethodsOrder}
          onChange={e => setConfig({...config, paymentMethodsOrder: e.target.value})}
        />
        <p style={{ margin: '-8px 0 14px', fontSize: '11px', color: '#888' }}>
          Blank omits <code>payment-methods-order</code> entirely rather than sending an empty value.
        </p>
        <label style={labelStyle}>Pre-selected Method</label>
        <select style={inputStyle} value={config.preSelectedPaymentMethod} onChange={e => setConfig({...config, preSelectedPaymentMethod: e.target.value})}>
          <option value="">(none — omit attribute)</option>
          <option value="CARD">CARD</option>
          <option value="BNPL">BNPL</option>
          <option value="OPEN_BANKING">OPEN_BANKING</option>
        </select>
        <label style={labelStyle}>Checkout Title</label>
        <input style={inputStyle} value={config.title} onChange={e => setConfig({...config, title: e.target.value})} />
        <label style={labelStyle}>Currency</label>
        <select style={inputStyle} value={currency} onChange={e => handleCurrencyChange(e.target.value)}>
          {CURRENCIES.map(c => (
            <option key={c.code} value={c.code}>{c.label}</option>
          ))}
        </select>
        <p style={{ margin: '-8px 0 14px', fontSize: '11px', color: '#888' }}>
          Saved immediately{currencySaved ? ' — saved' : ''}. Sent as <code>currency</code> on
          <code>&lt;super-checkout&gt;</code> and the other components, and on every backend
          call as <code>X-Currency</code>, so <code>/checkout-sessions</code> and
          <code>/payments</code> use it too. Amounts are minor units either way — switching
          currency does not convert them.
        </p>
        <label style={labelStyle}>Amount ({currencySymbol(currency)})</label>
        <div style={{ position: 'relative', marginBottom: '15px' }}>
          <span style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', fontSize: '14px', color: '#555' }}>{currencySymbol(currency)}</span>
          <input
            style={{ ...inputStyle, paddingLeft: '24px', marginBottom: 0 }}
            type="number"
            min="0"
            step="0.01"
            value={(config.amount / 100).toFixed(2)}
            onChange={e => setConfig({ ...config, amount: Math.round(parseFloat(e.target.value || 0) * 100) })}
          />
        </div>
        <label style={labelStyle}>display-auth</label>
        <select
          style={inputStyle}
          value={config.displayAuth === true ? 'true' : 'false'}
          onChange={e => setConfig({ ...config, displayAuth: e.target.value === 'true' })}
        >
          <option value="false">false (default) — hide the login</option>
          <option value="true">true — show Super's 1-click login</option>
        </select>
        <p style={{ margin: '-8px 0 14px', fontSize: '11px', color: '#888' }}>
          Set on the component as <code>display-auth</code>. False hides the mobile-number
          login shown beside the payment methods.
        </p>
        <label style={labelStyle}>preferNativeActions</label>
        <select
          style={inputStyle}
          value={config.preferNativeActions === false ? 'false' : 'true'}
          onChange={e => setConfig({ ...config, preferNativeActions: e.target.value === 'true' })}
        >
          <option value="true">true (default) — complete inline</option>
          <option value="false">false — omit the flag, redirect</option>
        </select>
        <p style={{ margin: '-8px 0 14px', fontSize: '11px', color: '#888' }}>
          Sent on <code>/proceed</code> for express wallet payments. True returns a
          <code>nativeNextAction</code> handed to <code>handleNextAction()</code>. False omits
          the flag entirely, which is the flow the Express Wallets docs describe and
          redirects to the hosted page.
        </p>
        <label style={labelStyle}>Hide Postcode</label>
        <select
          style={inputStyle}
          value={config.hidePostCode ? 'true' : 'false'}
          onChange={e => setConfig({ ...config, hidePostCode: e.target.value === 'true' })}
        >
          <option value="false">false (default — attribute omitted)</option>
          <option value="true">true — send hide-post-code="true"</option>
        </select>
        <p style={{ margin: '-8px 0 14px', fontSize: '11px', color: '#888' }}>
          Sent on <code>&lt;super-checkout&gt;</code> and <code>&lt;super-single-checkout&gt;</code> as
          <code>hide-post-code</code>. False omits the attribute entirely rather than sending
          <code>"false"</code>.
        </p>
        <p style={{ margin: '-4px 0 14px', fontSize: '11px', color: '#888' }}>
          The attribute is camelCased to <code>hidePostCode</code> at runtime, which the v2
          test and production bundles both carry (17 occurrences, checked 30 Nov 2026). It
          reaches the card iframe in the same config as <code>locale</code> and
          <code>countryCode</code>, so it only affects the card form.
        </p>
        <label style={labelStyle}>Pay Button Placement</label>
        <select
          style={inputStyle}
          value={config.payButtonInComponent ? 'true' : 'false'}
          onChange={e => setConfig({ ...config, payButtonInComponent: e.target.value === 'true' })}
        >
          <option value="false">outside (default) — page renders its own button</option>
          <option value="true">inside — slot="pay-button" child of the component</option>
        </select>
        <p style={{ margin: '-8px 0 14px', fontSize: '11px', color: '#888' }}>
          Embedded Payments §3.3. Inside mode renders the Pay button as a child of
          <code>&lt;super-checkout&gt;</code> carrying <code>slot="pay-button"</code>; without
          that attribute the component does not display it at all. Super then positions
          the button beneath the payment details and sets <code>data-super-busy</code> on
          the component while a payment submits, which the page's CSS uses to swap the
          label for a spinner. The click handler is identical either way — it still calls
          <code>superCheckout.submit()</code>. Styling stays entirely the page's.
        </p>
        <p style={{ margin: '-4px 0 14px', fontSize: '11px', color: '#888' }}>
          Applied on the <strong>Embedded Payment</strong> page. The docs scope this to
          custom integrations built against <code>payment.js</code> — the e-commerce
          plugins render their own Pay button and do not support it.
        </p>
        {!config.preSelectedPaymentMethod && (
          <p style={{ margin: '0 0 12px', padding: '8px 10px', borderRadius: '6px', backgroundColor: '#fff8e1', border: '1px solid #ffc107', fontSize: '11px' }}>
            With no pre-selected method, a sole payment method renders unlabelled and
            without a border — it appears as blank clickable space until clicked.
          </p>
        )}
        <button onClick={() => localStorage.setItem('sdk_config', JSON.stringify(config))} style={btnStyle}>Save Settings</button>

        <h3 style={{ marginTop: '24px', marginBottom: '12px', fontSize: '14px', fontWeight: '600' }}>API Version</h3>
        <div style={{ display: 'flex', gap: '10px' }}>
          {['2026-04-01', '2026-08-01'].map(v => (
            <button
              key={v}
              onClick={() => handleApiVersionChange(v)}
              style={{
                padding: '8px 16px', borderRadius: '8px', border: '2px solid',
                borderColor: apiVersion === v ? '#000' : '#ddd',
                backgroundColor: apiVersion === v ? '#000' : '#fff',
                color: apiVersion === v ? '#fff' : '#333',
                fontWeight: apiVersion === v ? '700' : '400',
                fontSize: '13px', cursor: 'pointer', fontFamily: 'monospace',
              }}
            >
              {v}
            </button>
          ))}
        </div>

        <h3 style={{ marginTop: '24px', marginBottom: '12px', fontSize: '14px', fontWeight: '600' }}>Shopper</h3>
        <p style={{ margin: '0 0 10px', fontSize: '12px', color: '#666' }}>
          Sent as the <code>shopper</code> object on <code>/checkout-sessions</code>. Applies
          to every scenario, not just this page. <code>2026-04-01</code> accepts the object and
          ignores it, so it is only sent on <code>2026-08-01</code>.
        </p>
        <label style={labelStyle}>phone</label>
        <input
          style={inputStyle}
          value={shopper.phone}
          placeholder="+447…"
          onChange={e => setShopper({ ...shopper, phone: e.target.value })}
        />
        <p style={{ margin: '-10px 0 14px', fontSize: '11px', color: '#888' }}>
          Must be a real GB or US number in E.164 format — the API validates it, and Ofcom's
          reserved <code>07700 900xxx</code> test range is rejected.
        </p>
        <label style={labelStyle}>email</label>
        <input
          style={inputStyle}
          value={shopper.email}
          placeholder="shopper@example.com"
          onChange={e => setShopper({ ...shopper, email: e.target.value })}
        />
        <p style={{ margin: '-10px 0 14px', fontSize: '11px', color: '#888' }}>
          Leave a field blank and save to drop it from the object. Blank both and the
          <code>shopper</code> object is left out of the request altogether, which is how to
          test what the component does without one.
        </p>
        <button onClick={handleSaveShopper} style={{ ...btnStyle, backgroundColor: '#5C4BBC', color: '#fff' }}>
          {shopperSaved ? 'Saved' : 'Save Shopper'}
        </button>

        <h3 style={{ marginTop: '24px', marginBottom: '12px', fontSize: '14px', fontWeight: '600' }}>Credit Popup</h3>
        <p style={{ margin: '0 0 10px', fontSize: '12px', color: '#666' }}>
          Sets <code>support-credit-popup</code> on the save-card and modal checkouts.
        </p>
        <div style={{ display: 'flex', gap: '10px' }}>
          {[{ label: 'Enabled', val: true }, { label: 'Disabled', val: false }].map(o => (
            <button
              key={o.label}
              onClick={() => handleCreditPopupChange(o.val)}
              style={{
                padding: '8px 16px', borderRadius: '8px', border: '2px solid',
                borderColor: creditPopup === o.val ? '#000' : '#ddd',
                backgroundColor: creditPopup === o.val ? '#000' : '#fff',
                color: creditPopup === o.val ? '#fff' : '#333',
                fontWeight: creditPopup === o.val ? '700' : '400',
                fontSize: '13px', cursor: 'pointer',
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      {/* Off-Session Card Registration Section */}
      <div>
        <h2>Saved Cards</h2>

        {statusMessage && (
          <p style={{ color: statusMessage.includes('success') ? '#27ae60' : '#e74c3c', fontSize: '14px', marginBottom: '10px' }}>
            {statusMessage}
          </p>
        )}

        {/* Saved Cards Display */}
        {savedCards.length > 0 && (
          <div style={{ marginBottom: '20px' }}>
            {savedCards.map((card) => (
              <div
                key={card.id}
                onClick={() => {
                  console.log("Selected Card ID:", card.id);
                }}
                style={{
                  ...cardDisplayStyle,
                  cursor: 'pointer',
                  border: '2px solid transparent'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '15px' }}>
                  <div style={cardChipStyle}>
                    <div style={{ width: '30px', height: '22px', borderRadius: '4px', background: 'linear-gradient(135deg, #d4af37 0%, #f2d06b 50%, #d4af37 100%)' }}></div>
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                      <span style={{ fontWeight: 'bold', color: getBrandColor(card.brand), fontSize: '14px', letterSpacing: '1px' }}>
                        {getBrandLogo(card.brand)}
                      </span>
                      <span style={{ fontSize: '10px', color: '#fff' }}>{card.brand}</span>
                    </div>
                    <span style={{ fontFamily: 'monospace', fontSize: '16px', letterSpacing: '2px', color: '#fff' }}>
                      •••• •••• •••• {card.last4}
                    </span>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveCard(card.id);
                    }}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '18px', color: '#fff', opacity: 0.7 }}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* ── Customer browser ───────────────────────────────────────────── */}
        <div style={{ marginBottom: '18px', padding: '16px', backgroundColor: '#fafafa', borderRadius: '12px', border: '1px solid #e0e0e0' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
            <h3 style={{ margin: 0, fontSize: '15px', flex: 1 }}>Browse Customers</h3>
            <button
              onClick={() => loadCustomerList(1)}
              disabled={custListLoading}
              style={{ padding: '6px 12px', borderRadius: '6px', border: 'none', backgroundColor: '#1976d2', color: '#fff', fontSize: '12px', fontWeight: '600', cursor: custListLoading ? 'not-allowed' : 'pointer', opacity: custListLoading ? 0.6 : 1 }}
            >
              {custListLoading ? 'Loading...' : custList.length ? 'Refresh' : 'Load customers'}
            </button>
          </div>
          <p style={{ margin: '0 0 12px', fontSize: '12px', color: '#666' }}>
            Pick a customer by the payment methods they have saved. Selecting one sets it
            as the active customer for every flow. This list is always read on
            <code> 2026-08-01</code> — <code>2026-04-01</code> omits the card object
            entirely, so brand, last 4 and wallet type would all be unavailable.
          </p>

          {custListError && (
            <p style={{ color: '#e74c3c', fontSize: '12px', margin: '0 0 10px' }}>{custListError}</p>
          )}

          {custList.length > 0 && (
            <>
              <div style={{ display: 'flex', gap: '8px', marginBottom: '10px', flexWrap: 'wrap' }}>
                {[
                  { k: 'ALL', label: 'All' },
                  { k: 'ENABLED', label: 'Has enabled card' },
                  { k: 'WALLET', label: 'Wallet-saved' },
                  { k: 'NONE', label: 'No payment methods' },
                ].map(o => (
                  <button
                    key={o.k}
                    onClick={() => changeCustFilter(o.k)}
                    style={{
                      padding: '5px 11px', borderRadius: '20px', fontSize: '12px', cursor: 'pointer',
                      border: '1px solid', borderColor: custFilter === o.k ? '#000' : '#ddd',
                      backgroundColor: custFilter === o.k ? '#000' : '#fff',
                      color: custFilter === o.k ? '#fff' : '#333',
                    }}
                  >
                    {o.label}
                  </button>
                ))}
                <input
                  placeholder="Search id / reference"
                  value={custSearch}
                  onChange={e => { setCustSearch(e.target.value); setCustShowAll(false); }}
                  style={{ flex: 1, minWidth: '160px', padding: '5px 10px', borderRadius: '6px', border: '1px solid #ddd', fontSize: '12px' }}
                />
              </div>

              <div style={{ maxHeight: '340px', overflowY: 'auto', border: '1px solid #e8e8e8', borderRadius: '8px', backgroundColor: '#fff' }}>
                {visibleCustomers
                  .map(cu => {
                    const pms = cu.paymentMethods || [];
                    const active = cu.id === customerId;
                    return (
                      <div
                        key={cu.id}
                        style={{
                          padding: '10px 12px', borderBottom: '1px solid #f0f0f0',
                          backgroundColor: active ? '#e8f5e9' : 'transparent',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <code style={{ fontSize: '11px', color: '#333' }}>{cu.id}</code>
                            {cu.externalReference && (
                              <span style={{ fontSize: '11px', color: '#888', marginLeft: '8px' }}>
                                {cu.externalReference}
                              </span>
                            )}
                          </div>
                          <button
                            onClick={() => selectCustomer(cu.id)}
                            disabled={active}
                            style={{
                              flexShrink: 0, padding: '4px 12px', borderRadius: '6px', fontSize: '12px',
                              fontWeight: '600', cursor: active ? 'default' : 'pointer',
                              border: '1px solid', borderColor: active ? '#4CAF50' : '#ddd',
                              backgroundColor: active ? '#4CAF50' : '#fff',
                              color: active ? '#fff' : '#333',
                            }}
                          >
                            {active ? 'Active' : 'Use'}
                          </button>
                        </div>

                        {pms.length === 0 ? (
                          <div style={{ fontSize: '11px', color: '#aaa', marginTop: '5px' }}>No payment methods</div>
                        ) : (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px', marginTop: '6px' }}>
                            {pms.map(pm => {
                              const card = pm.card || {};
                              // Google Pay reports walletType; Apple Pay instead
                              // encodes it in the brand, e.g. "visa_applepay".
                              const wallet = (/apple/i.test(card.walletType || '') || /applepay|apple_pay/i.test(card.brand || ''))
                                ? 'apple_pay'
                                : (/google/i.test(card.walletType || '') || /googlepay|google_pay/i.test(card.brand || ''))
                                  ? 'google_pay'
                                  : null;
                              const walletIcon = wallet === 'apple_pay' ? '🍎' : wallet === 'google_pay' ? '🔵' : null;
                              const walletLabel = wallet === 'apple_pay' ? 'Apple Pay' : wallet === 'google_pay' ? 'Google Pay' : null;
                              // Strip the wallet suffix so the underlying scheme reads cleanly.
                              const baseBrand = (card.brand || '')
                                .replace(/[_-]?(applepay|apple_pay|googlepay|google_pay)/ig, '') || pm.type;
                              const enabled = pm.status === 'ENABLED';
                              return (
                                <span
                                  key={pm.id}
                                  title={`${pm.id}\nstatus: ${pm.status}\nusage: ${pm.usage || '—'}\nwalletType: ${card.walletType || 'none'}\nbrand: ${card.brand || '—'}`}
                                  style={{
                                    fontSize: '11px', padding: '3px 8px', borderRadius: '20px',
                                    border: '1px solid',
                                    borderColor: enabled ? '#4CAF50' : pm.status === 'REQUIRES_ACTION' ? '#ffc107' : '#ddd',
                                    backgroundColor: enabled ? '#f1f8f2' : pm.status === 'REQUIRES_ACTION' ? '#fff8e1' : '#fafafa',
                                    color: enabled ? '#2e7d32' : '#777',
                                  }}
                                >
                                  {walletIcon ? `${walletIcon} ` : ''}
                                  {baseBrand}
                                  {card.last4 ? ` ••${card.last4}` : ''}
                                  {walletLabel ? ` · ${walletLabel}` : ''}
                                  {enabled ? '' : ` · ${pm.status}`}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px', fontSize: '12px', color: '#666' }}>
                <span style={{ flex: 1 }}>
                  {filteredCustomers.length === 0
                    ? 'No customers match this filter on the current page.'
                    : custShowAll
                      ? `Showing all ${filteredCustomers.length} matches on this page`
                      : `Showing ${visibleCustomers.length} of ${filteredCustomers.length} matches on this page`}
                </span>
                {filteredCustomers.length > CUSTOMER_PREVIEW_LIMIT && (
                  <button
                    onClick={() => setCustShowAll(v => !v)}
                    style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid #ddd', backgroundColor: '#fff', cursor: 'pointer', fontSize: '12px' }}
                  >
                    {custShowAll ? `Show top ${CUSTOMER_PREVIEW_LIMIT}` : `Show all ${filteredCustomers.length}`}
                  </button>
                )}
              </div>

              {custPageInfo && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '10px', fontSize: '12px', color: '#666' }}>
                  <button
                    onClick={() => loadCustomerList(custPage - 1)}
                    disabled={custPage <= 1 || custListLoading}
                    style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid #ddd', backgroundColor: '#fff', cursor: custPage <= 1 ? 'not-allowed' : 'pointer', opacity: custPage <= 1 ? 0.5 : 1 }}
                  >
                    ← Prev
                  </button>
                  <span style={{ flex: 1, textAlign: 'center' }}>
                    Page {custPageInfo.currentPage} of {custPageInfo.lastPage}
                  </span>
                  <button
                    onClick={() => loadCustomerList(custPage + 1)}
                    disabled={!custPageInfo.hasNextPage || custListLoading}
                    style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid #ddd', backgroundColor: '#fff', cursor: !custPageInfo.hasNextPage ? 'not-allowed' : 'pointer', opacity: !custPageInfo.hasNextPage ? 0.5 : 1 }}
                  >
                    Next →
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* Customer ID row */}
        {customerId && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px', padding: '8px 12px', backgroundColor: '#f5f5f5', borderRadius: '8px', fontSize: '12px', color: '#666' }}>
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              Customer: <code style={{ color: '#333' }}>{customerId}</code>
            </span>
            <button
              onClick={() => {
                localStorage.removeItem(`super_customer_id_${environment}`);
                setCustomerId(null);
              }}
              style={{ flexShrink: 0, padding: '4px 10px', backgroundColor: '#fff', border: '1px solid #ddd', borderRadius: '6px', cursor: 'pointer', fontSize: '12px', color: '#e53935', fontWeight: '600' }}
            >
              Reset
            </button>
          </div>
        )}

        {/* Add Card Form / Button */}
        {!sessionToken ? (
          <button onClick={handleRegisterCard} disabled={loading} style={btnSetup}>
            {loading ? 'Initializing...' : '+ Add Saved Card'}
          </button>
        ) : (
          <div>
            <p style={{ margin: '0 0 12px', fontSize: '13px', color: '#999' }}>Your card details are encrypted and stored securely.</p>
            <super-card session-token={sessionToken} test-use-otp="true"></super-card>
            {isSdkReady && (
              <button
                onClick={handleSaveCard}
                disabled={submitting}
                style={{ ...btnStyle, marginTop: '12px', backgroundColor: '#000', color: '#fff' }}
              >
                {submitting ? 'Saving...' : 'Save Card'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Custom Credentials — spans full width below the 3-column grid */}
      <div style={{ gridColumn: '1 / -1', backgroundColor: '#f9f9f9', padding: '25px', borderRadius: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '6px' }}>
          <h2 style={{ margin: 0, fontSize: '16px' }}>Custom Credentials</h2>
          {customCredsActive && (
            <span style={{ padding: '2px 10px', backgroundColor: '#e8f5e9', border: '1px solid #4CAF50', borderRadius: '20px', fontSize: '12px', color: '#2e7d32', fontWeight: 'bold' }}>
              Active
            </span>
          )}
        </div>
        <p style={{ margin: '0 0 16px', fontSize: '13px', color: '#666' }}>
          Enter credentials for a custom account. Choose which base URL to use, then click Apply.
        </p>

        <div className="creds-grid">
          <div>
            <label style={{ ...labelStyle, display: 'block' }}>Secret Key</label>
            <input
              style={{ ...inputStyle, fontFamily: 'monospace', fontSize: '12px' }}
              placeholder="sk_test_... or sk_stag_..."
              value={customCreds.api_key}
              onChange={e => setCustomCreds({ ...customCreds, api_key: e.target.value })}
            />
          </div>
          <div>
            <label style={{ ...labelStyle, display: 'block' }}>Initiator ID</label>
            <input
              style={{ ...inputStyle, fontFamily: 'monospace', fontSize: '12px' }}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              value={customCreds.initiator_id}
              onChange={e => setCustomCreds({ ...customCreds, initiator_id: e.target.value })}
            />
          </div>
          <div>
            <label style={{ ...labelStyle, display: 'block' }}>Brand ID</label>
            <input
              style={{ ...inputStyle, fontFamily: 'monospace', fontSize: '12px' }}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              value={customCreds.brand_id}
              onChange={e => setCustomCreds({ ...customCreds, brand_id: e.target.value })}
            />
          </div>
          <div>
            <label style={{ ...labelStyle, display: 'block' }}>Base URL</label>
            <select
              style={inputStyle}
              value={customCreds.envType}
              onChange={e => setCustomCreds({ ...customCreds, envType: e.target.value })}
            >
              <option value="test">Test</option>
              <option value="staging">Staging</option>
              <option value="production">Production</option>
            </select>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '10px', marginTop: '14px', alignItems: 'center' }}>
          <button onClick={handleApplyCustomCreds} style={{ ...btnStyle, margin: 0 }}>
            Apply
          </button>
          <button
            onClick={handleClearCustomCreds}
            style={{ ...btnStyle, margin: 0, backgroundColor: '#fff', color: '#e53935', border: '1px solid #e53935' }}
          >
            Clear
          </button>
          {customCredsStatus && (
            <span style={{ fontSize: '13px', color: customCredsStatus.startsWith('success') ? '#2e7d32' : '#e53935' }}>
              {customCredsStatus.split(':')[1]}
            </span>
          )}
        </div>
      </div>

    </div>
  );
};

const cardDisplayStyle = {
  background: 'linear-gradient(135deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%)',
  borderRadius: '12px',
  padding: '20px',
  marginBottom: '12px',
  color: '#fff',
  boxShadow: '0 4px 15px rgba(0,0,0,0.15)',
  transition: 'transform 0.2s',
};

const cardChipStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
};

const inputStyle = { padding: '12px', borderRadius: '8px', border: '1px solid #ddd', width: '100%', marginBottom: '15px' };
const labelStyle = { fontWeight: 'bold', fontSize: '12px', display: 'block', marginBottom: '5px' };
const btnStyle = { width: '100%', padding: '15px', borderRadius: '8px', border: 'none', cursor: 'pointer', fontWeight: 'bold' };
const btnSetup = { padding: '15px 30px', backgroundColor: '#4CAF50', color: '#fff', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' };

export default AccountPage;
