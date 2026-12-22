import React, { useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import './styles/responsive.css';
import { getCurrency } from './currency';
import NavBar from './components/navBar';
import EmbeddedPage from './components/embedded';
import MarketingPage from './components/marketing';
import Success from './components/Redirects/success';
import Failure from './components/Redirects/failure';
import AccountPage from './components/account';
import DepositFlow from './components/depositFlow';
import SavedCardCheckout from './components/savedCardCheckout';
import HomePage from './components/home';
import RequestLog from './components/requestLog';
import WebhookLog from './components/webhookLog';
import MockCheckout from './components/mockCheckout';
import UpsellCheckout from './components/upsell';
import CardValidityCheckout from './components/cardValidity';
import BnplPopupCheckout from './components/bnplPopup';
import ClientMock from './components/clientMock';
import CustomisationPage from './components/customisation';
import ModalCheckout from './components/modalCheckout';
import DropdownCheckout from './components/dropdownCheckout';
import OrchestratorFlow from './components/orchestrator';
import SingleSessionCheckout from './components/singleSession';

// ─────────────────────────────────────────────────────────────────────────────
// Global card-data interceptor – runs at module load time, before any SDK
// scripts are injected, so it wraps fetch/XHR from the very first request.
// Stripe's card iframe makes calls from its own origin so those won't be
// visible here, BUT the super-card SDK typically makes at least one call from
// the main-window context (to its own API) that carries the Stripe token and
// card fingerprint. We deep-scan every JSON response from *.stripe.com or
// *.superpayments.com for last4 / brand and store it in window.__stripeCardData.
// ─────────────────────────────────────────────────────────────────────────────
// Stamp the selected API version on every call to our own backend. The
// backend used to hold this in a module-level global, which silently reset to
// the default whenever the free Render instance spun down — the UI still
// showed the chosen version while requests went out on the old one. Sending it
// per request makes it immune to restarts.
(function installApiVersionHeader() {
  if (window.__superApiVersionSet) return;
  window.__superApiVersionSet = true;

  const BACKEND = process.env.REACT_APP_BACKEND_URL || '';
  const origFetch = window.fetch;

  const isOwnBackend = (url) => {
    try {
      const u = new URL(url, window.location.origin);
      if (BACKEND) return u.origin === new URL(BACKEND, window.location.origin).origin;
      return u.origin === window.location.origin;
    } catch (e) {
      return false;
    }
  };

  window.fetch = function (input, init = {}) {
    const url = typeof input === 'string' ? input : input?.url;
    if (url && isOwnBackend(url)) {
      const version = localStorage.getItem('super_api_version') || '2026-04-01';
      const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined) || {});
      headers.set('X-Api-Version', version);
      // Shopper details live in Account Settings and ride along on every backend
      // call, so no page has to thread them through its own request body. A
      // stored empty string is a deliberate clear and is sent as such — the
      // backend treats it as "omit this field", not "use the default". A key
      // that was never set is left off entirely so the default still applies.
      ['phone', 'email'].forEach((field) => {
        const stored = localStorage.getItem(`super_shopper_${field}`);
        if (stored !== null) {
          headers.set(`X-Shopper-${field === 'phone' ? 'Phone' : 'Email'}`, stored);
        }
      });
      // Currency is set in the same place, and rides along for the same reason:
      // no page should have to thread it through its own request body.
      headers.set('X-Currency', getCurrency());
      init = { ...init, headers };
    }
    return origFetch.call(this, input, init);
  };
})();

(function installCardInterceptor() {
  if (window.__superInterceptorSet) return;
  window.__superInterceptorSet = true;
  window.__stripeCardData = null;

  const TARGET = /stripe\.com|superpayments\.com|adyen\.com/;

  // Recursively hunt for { last4, brand } inside any JSON object
  // Handles both Stripe (last4) and Adyen (lastFour) field names
  const findCard = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 8) return null;
    const l4 = obj.last4 ?? obj.Last4 ?? obj.last_four ?? obj.lastFour ?? obj.lastFourDigits;
    if (l4 && String(l4).replace(/\D/g, '').length === 4) {
      return {
        last4: String(l4).replace(/\D/g, ''),
        brand: (obj.brand || obj.display_brand || obj.network || obj.paymentMethod || obj.cardBrand || '').toUpperCase()
      };
    }
    if (obj.card?.last4 || obj.card?.lastFour) {
      return {
        last4: String(obj.card.last4 || obj.card.lastFour),
        brand: (obj.card.brand || obj.card.display_brand || obj.card.cardBrand || '').toUpperCase()
      };
    }
    for (const key of Object.keys(obj)) {
      const hit = findCard(obj[key], depth + 1);
      if (hit) return hit;
    }
    return null;
  };

  const store = (data, source) => {
    // Check for Adyen bin lookup response — gives us brand before last4 is known
    if (Array.isArray(data?.brands) && data.brands[0]?.brand) {
      window.__adyenCardBrand = data.brands[0].brand.toUpperCase();
      console.log(`[CardInterceptor][${source}] captured brand from bin lookup:`, window.__adyenCardBrand);
    }
    const card = findCard(data);
    if (card?.last4) {
      window.__stripeCardData = card;
      console.log(`[CardInterceptor][${source}] captured:`, card);
    }
  };

  // ── Patch fetch ────────────────────────────────────────────────────────────
  const _fetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await _fetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url ?? '');
      if (TARGET.test(url)) {
        res.clone().json().then(d => store(d, 'fetch')).catch(() => {});
      }
    } catch (_) {}
    return res;
  };

  // ── Patch XHR ─────────────────────────────────────────────────────────────
  const _XHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function PatchedXHR() {
    const xhr = new _XHR();
    let _url = '';
    const _open = xhr.open.bind(xhr);
    xhr.open = (method, url, ...rest) => { _url = url || ''; return _open(method, url, ...rest); };
    xhr.addEventListener('load', () => {
      if (!TARGET.test(_url)) return;
      try { store(JSON.parse(xhr.responseText), 'XHR'); } catch (_) {}
    });
    return xhr; // returning a non-primitive from `new` yields that object
  };
  window.XMLHttpRequest.prototype = _XHR.prototype;
})();

const SDK_CONFIG = {
  test: {
    publicKey: 'pk_test_rJymaAd15u632MMGpkW1tQziKDWCXQcc0dWDOjGl',
    integrationId: 'db0d5525-0b17-4acf-b4f5-8c47405e7079',
  },
  staging: {
    publicKey: 'pk_stag_KGQ2yHCbOPDg8YMi_22SYfis4gSay7aPXzWe5UzH',
    integrationId: '39733f1a-8a06-47e2-9fdb-38c5c78662eb',
  },
  production: {
    publicKey: null,
    integrationId: process.env.REACT_APP_SUPER_PROD_INTEGRATION_ID || '',
  },
};

const CDN_URLS = {
  test:       { superJs: 'https://cdn.superpayments.com/js/test/super.js',       paymentJs: 'https://cdn.superpayments.com/js/test/payment.js' },
  staging:    { superJs: 'https://cdn.superpayments.com/js/staging/super.js',    paymentJs: 'https://cdn.superpayments.com/js/staging/payment.js' },
  production: { superJs: 'https://cdn.superpayments.com/js/production/super.js', paymentJs: 'https://cdn.superpayments.com/js/payment.js' },
};

const App = () => {
  const sdkEnv = localStorage.getItem('super_environment') || 'test';
  const sdkConfig = SDK_CONFIG[sdkEnv] || SDK_CONFIG.test;
  const cdnUrls = CDN_URLS[sdkEnv] || CDN_URLS.test;

  useEffect(() => {
    // 1. Load Marketing Assets Script (super.js)
    if (!document.getElementById('super-js-sdk')) {
      const marketingScript = document.createElement('script');
      marketingScript.id = 'super-js-sdk';
      marketingScript.src = cdnUrls.superJs;
      marketingScript.async = true;
      marketingScript.onload = () => {
        if (window.superjs && sdkConfig.publicKey) {
          window.superjs.init(sdkConfig.publicKey, {
            integrationId: sdkConfig.integrationId,
            platform: 'custom',
            page: 'cart'
          });
        }
      };
      document.body.appendChild(marketingScript);
    }

    // 2. Load Embedded Checkout Script (payment.js)
    if (!document.getElementById('super-payment-sdk')) {
      const paymentScript = document.createElement('script');
      paymentScript.id = 'super-payment-sdk';
      paymentScript.src = cdnUrls.paymentJs;
      paymentScript.async = true;
      document.body.appendChild(paymentScript);
    }
  }, []);

  return (
    <Router>
      <NavBar />
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/embedded" element={<EmbeddedPage />} />
        <Route path="/marketing" element={<MarketingPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/saved-card" element={<SavedCardCheckout />} />
        <Route path="/deposit" element={<DepositFlow />} />
        <Route path="/logs" element={<RequestLog />} />
        <Route path="/webhooks" element={<WebhookLog />} />
        <Route path="/mock-checkout" element={<MockCheckout />} />
        <Route path="/upsell" element={<UpsellCheckout />} />
        <Route path="/card-validity" element={<CardValidityCheckout />} />
        <Route path="/bnpl-popup" element={<BnplPopupCheckout />} />
        <Route path="/client-mock" element={<ClientMock />} />
        <Route path="/customisation" element={<CustomisationPage />} />
        <Route path="/modal-checkout" element={<ModalCheckout />} />
        <Route path="/dropdown-checkout" element={<DropdownCheckout />} />
        <Route path="/orchestrator" element={<OrchestratorFlow />} />
        <Route path="/single-session" element={<SingleSessionCheckout />} />
        <Route path="/success" element={<Success />} />
        <Route path="/failure" element={<Failure />} />
      </Routes>
    </Router>
  );
};

export default App;