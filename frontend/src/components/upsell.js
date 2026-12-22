import React, { useState, useEffect, useRef } from 'react';
import { getCurrency, money, currencySymbol } from '../currency';
import { proceedAddressFields } from '../walletAddress';
import InitialPayOffSession from './initialPayOffSession';

const API_BASE = process.env.REACT_APP_BACKEND_URL || '';

const PRODUCT = {
  name: 'Super Wireless Headphones',
  description: 'Premium noise-cancelling headphones with 30-hour battery life, adaptive ANC, and hi-res audio.',
  price: 4999,
  get priceDisplay() { return money(this.price); },
  emoji: '🎧',
};

const DISPLAY_OPTIONS = [
  { value: 'CARD',            label: 'Card & BNPL',        emoji: '💳', description: 'Shows card entry and Buy Now Pay Later options.' },
  { value: 'BNPL',            label: 'BNPL',               emoji: '🛒', description: 'Shows Buy Now Pay Later options only.' },
  { value: 'EXPRESS_WALLETS', label: 'Apple & Google Pay', emoji: '📱', description: 'Shows Apple Pay and Google Pay express buttons.' },
  { value: 'APPLE_PAY',       label: 'Apple Pay',          emoji: '🍎', description: 'Shows Apple Pay only.' },
  { value: 'GOOGLE_PAY',      label: 'Google Pay',         emoji: '🔵', description: 'Shows Google Pay only.' },
  { value: 'OPEN_BANKING',    label: 'Open Banking',       emoji: '🏦', description: 'Shows Open Banking payment option.' },
];

const FLOWS = [
  {
    id: 'upsell',
    title: 'Upsell',
    emoji: '⚡',
    description: 'Session locked to customer\'s saved card. Uses super-checkout. No card entry — instant charge.',
    badge: 'paymentMethodId',
    color: '#e91e8c',
  },
  {
    id: 'save-card',
    title: 'Save Card + Take Payment',
    emoji: '💾',
    description: 'Customer enters (or selects) a payment method which is saved. Uses super-single-checkout with configurable display.',
    badge: 'savePaymentMethod',
    color: '#1976d2',
  },
  {
    id: 'initial-pay',
    title: '04-01 Save card and take Payment',
    emoji: '🔁',
    description: 'Create the customer up front, then take an on-session payment that stores the card for later off-session charges.',
    badge: 'offSession',
    color: '#5C4BBC',
  },
];

const FlowBadge = ({ flow }) => {
  const f = FLOWS.find(f => f.id === flow);
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: '6px',
      padding: '6px 14px', borderRadius: '20px', fontSize: '13px', fontWeight: '600',
      backgroundColor: f ? f.color : '#e91e8c', color: '#fff',
    }}>
      {f ? f.emoji : '⚡'} Checkout{f ? ` — ${f.title}` : ''}
    </span>
  );
};

const UpsellCheckout = () => {
  // step: flow-select | display-select | basket | upsell-checkout | save-card-checkout
  const [step, setStep] = useState('flow-select');
  const [flow, setFlow] = useState(null);
  const [paymentToDisplay, setPaymentToDisplay] = useState(null);
  // savePaymentMethodOptions.futureUsage on /proceed. OFF_SESSION stores the
  // card for merchant-initiated charges; ON_SESSION is the one-click case,
  // which is what the component should offer a returning shopper.
  const [futureUsage, setFutureUsage] = useState('OFF_SESSION');
  // Upsell flow's own savePaymentMethodOptions.futureUsage. '' means the key
  // is omitted from /proceed entirely, which leaves the saved card on whatever
  // futureUsage it already had — the shopper-declined-the-upsell path. Setting
  // OFF_SESSION promotes an ON_SESSION card so renewals can be charged later.
  const [upsellFutureUsage, setUpsellFutureUsage] = useState('');
  const [cardCheck, setCardCheck] = useState(null);
  const [sessionToken, setSessionToken] = useState(null);
  const [checkoutSessionId, setCheckoutSessionId] = useState(null);
  const [customerId, setCustomerId] = useState(null);
  const [cardLast4, setCardLast4] = useState(null);
  const [isSingleSdkReady, setIsSingleSdkReady] = useState(false);
  // display-auth on the component, set in Account settings. False hides Super's
  // mobile-number login beside the payment methods. Absent from sdk_config means
  // false, which is what this flow did before the setting existed.
  const [displayAuth] = useState(() => {
    const saved = localStorage.getItem('sdk_config');
    return saved ? JSON.parse(saved).displayAuth === true : false;
  });
  // preferNativeActions on /proceed, set in Account settings. True completes the
  // wallet payment inline via handleNextAction; false omits the flag entirely,
  // which is the flow the Express Wallets docs describe and redirects to the
  // hosted page. Read as !== false so an sdk_config saved before this setting
  // existed keeps the inline behaviour rather than silently switching.
  const [preferNativeActions] = useState(() => {
    const saved = localStorage.getItem('sdk_config');
    return saved ? JSON.parse(saved).preferNativeActions !== false : true;
  });
  // hide-post-code on the component, set in Account settings. True drops the
  // postcode field from the card form. Absent from sdk_config means false, so
  // the field shows unless the setting is turned on.
  const [hidePostCode] = useState(() => {
    const saved = localStorage.getItem('sdk_config');
    return saved ? JSON.parse(saved).hidePostCode === true : false;
  });
  const [checkoutAmount, setCheckoutAmount] = useState(PRODUCT.price);
  const [isCardValid, setIsCardValid] = useState(false);
  const [supportCreditPopup] = useState(() => localStorage.getItem('super_credit_popup') !== 'false');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const billingRef = useRef({ firstName: '', lastName: '', email: '', phone: '' });

  // Always holds the latest session/customer/amount for the wallets handler closure
  const walletCtxRef = useRef({});
  const walletsHandlerRegistered = useRef(false);
  // Labels each registration so the console shows which handler fired.
  const registrationSeq = useRef(0);

  const handleProceedResponse = async (proceedData, el, label) => {
    console.log(`[${label}] proceed response:`, proceedData);
    if (proceedData.nativeNextAction) {
      console.log(`[${label}] calling handleNextAction on element`);
      const result = await el.handleNextAction(proceedData.nativeNextAction);
      console.log(`[${label}] handleNextAction result:`, result);
      if (result.status === 'SUCCESS') {
        window.location.href = result.redirectUrl;
      } else {
        setError(result.errorMessage || 'Payment failed. Please try again.');
      }
      return;
    }
    if (proceedData.redirectUrl) {
      window.location.href = proceedData.redirectUrl;
      return;
    }
    setError(proceedData.detail || 'No redirect URL returned.');
  };


  useEffect(() => {
    walletCtxRef.current = { checkoutSessionId, customerId, checkoutAmount, futureUsage, preferNativeActions };
  }, [checkoutSessionId, customerId, checkoutAmount, futureUsage, preferNativeActions]);

  // ── Poll for super-single-checkout readiness (save-card flow) ────────────
  useEffect(() => {
    if (step !== 'save-card-checkout' || !sessionToken) return;
    setIsSingleSdkReady(false);
    setIsCardValid(true);
    const interval = setInterval(() => {
      const el = document.querySelector('super-single-checkout#flow-single-checkout');
      if (el && typeof el.submit === 'function') {
        setIsSingleSdkReady(true);
        clearInterval(interval);
        if (typeof el.registerCardDetailsHandler === 'function') {
          el.registerCardDetailsHandler((event) => {
            setIsCardValid(!!event.detail?.cardDetailsValid);
          });
        }
      }
    }, 500);
    return () => clearInterval(interval);
  }, [step, sessionToken]);

  // ── Register wallets handler on super-single-checkout (save-card flow) ───
  // The SDK only renders the Apple Pay / Google Pay buttons once this is
  // registered, so register as early as the element exposes the method.
  useEffect(() => {
    if (step !== 'save-card-checkout' || !sessionToken) return;
    walletsHandlerRegistered.current = false;

    const interval = setInterval(() => {
      const el = document.getElementById('flow-single-checkout');
      if (el && typeof el.registerWalletsHandler === 'function' && !walletsHandlerRegistered.current) {
        walletsHandlerRegistered.current = true;
        clearInterval(interval);

        const handlerId = ++registrationSeq.current;
        // Closed over at registration, deliberately, rather than read from the
        // ref when the handler fires. This is how merchant handlers are written
        // in practice: the session token is captured once when the handler is
        // built. An orphaned listener therefore proceeds the session it was
        // registered with, not the one on screen, which is why stray proceeds
        // arrive with a different session id to the real payment.
        const registeredSessionId = walletCtxRef.current.checkoutSessionId;
        el.registerWalletsHandler(async (event) => {
          console.log(`⚡ [SaveCard] wallets handler #${handlerId} FIRED — if you see more than one of these for a single tap, listeners have leaked`);
          console.log(`   handler #${handlerId} will proceed session ${registeredSessionId} (current session is ${walletCtxRef.current.checkoutSessionId})`);
          // This component sets displayExpressWalletsOnly via payment-to-display,
          // which is what makes the sheet request contact fields — so unlike the
          // embedded page the addresses should actually be populated here.
          const detail = event?.detail;
          console.log('[SaveCard] wallets handler fired:', detail?.type);
          console.log('[SaveCard] raw event.detail:', detail);
          console.log('[SaveCard] detail keys:', detail ? Object.keys(detail) : null);
          console.log('[SaveCard] email:', detail?.email);
          console.log('[SaveCard] billingAddress:', detail?.billingAddress);
          console.log('[SaveCard] shippingAddress:', detail?.shippingAddress);
          console.log('[SaveCard] proceed address fields:', proceedAddressFields(detail));
          setLoading(true);
          setError('');
          try {
            const ctx = walletCtxRef.current;
            // registeredSessionId, not ctx.checkoutSessionId: everything else is
            // read live so changing the amount still works, but the session is
            // the one this handler was born with.
            const response = await fetch(`${API_BASE}/checkout-sessions/${registeredSessionId}/proceed`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                amount: ctx.checkoutAmount,
                email: billingRef.current.email,
                phone: billingRef.current.phone,
                externalReference: `SAVECARD_ORDER_${Date.now()}`,
                wowcherFlow: true,
                customerId: ctx.customerId,
                futureUsage: ctx.futureUsage,
                ...proceedAddressFields(detail),
                preferNativeActions: ctx.preferNativeActions,
              }),
            });
            const proceedData = await response.json();
            handleProceedResponse(proceedData, el, 'SaveCardWallet');
          } catch (err) {
            console.error('[SaveCard] wallets handler error:', err);
            setError(err?.message || 'Communication error. Please try again.');
          } finally {
            setLoading(false);
          }
        });
        console.log(`✅ [SaveCard] wallets handler #${handlerId} registered`);
      }
    }, 500);

    // No unregister on teardown: merchants generally do not call
    // unregisterWalletHandler either, so the sandbox mirrors what they ship.
    // registerWalletsHandler replaces its AbortController without aborting the
    // previous one, so each re-entry leaves another listener on window that
    // nothing can remove, and one wallet tap fires /proceed once per listener.
    // The numbered handler logs make that visible rather than silent.
    return () => {
      clearInterval(interval);
      walletsHandlerRegistered.current = false;
    };
  }, [step, sessionToken]);

  // ── Load customer ID from localStorage ───────────────────────────────────
  const loadCustomerId = () => {
    const env = localStorage.getItem('super_environment') || 'test';
    const storedCustomerId = localStorage.getItem(`super_customer_id_${env}`);
    if (!storedCustomerId) throw new Error('No saved customer found. Please create a customer on the Account Settings page first.');
    return storedCustomerId;
  };

  // ── Upsell only: also requires an enabled saved card ─────────────────────
  const loadCustomer = async () => {
    const storedCustomerId = loadCustomerId();
    const custRes = await fetch(`${API_BASE}/customers/${storedCustomerId}`);
    const custData = await custRes.json();
    billingRef.current = {
      firstName: custData.firstName || '',
      lastName: custData.lastName || '',
      email: custData.emailAddress || '',
      phone: custData.phoneNumber || '',
    };
    const enabledCard = (custData.paymentMethods || []).find(pm => pm.type === 'CARD' && pm.status === 'ENABLED');
    if (!enabledCard) throw new Error('No enabled saved card found. Please add a card on the Account Settings page first.');
    return { customerId: storedCustomerId, enabledCard };
  };

  // ── handleUpsellProceed: lock session to saved card, use super-checkout ───
  const handleUpsellProceed = async () => {
    setLoading(true);
    setError('');
    setSessionToken(null);
    setCheckoutSessionId(null);
    try {
      const { customerId, enabledCard } = await loadCustomer();
      setCustomerId(customerId);
      setCardLast4(enabledCard.card?.last4 || null);
      const sessRes = await fetch(`${API_BASE}/checkout-sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId, paymentMethodId: enabledCard.id, upsellFlow: true }),
      });
      const sessData = await sessRes.json();
      if (!sessData.checkoutSessionToken) throw new Error(sessData.detail || 'Failed to create checkout session');
      setSessionToken(sessData.checkoutSessionToken);
      setCheckoutSessionId(sessData.checkoutSessionId);
      setStep('upsell-checkout');
    } catch (err) {
      setError(err.message || 'Failed to initialize checkout. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  // ── handleSaveCardProceed: create session with savePaymentMethod ──────────
  const handleSaveCardProceed = async () => {
    setLoading(true);
    setError('');
    try {
      const cid = loadCustomerId();
      const sessRes = await fetch(`${API_BASE}/checkout-sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customerId: cid, wowcherFlow: true }),
      });
      const sessData = await sessRes.json();
      if (!sessData.checkoutSessionToken) throw new Error(sessData.detail || 'Failed to create checkout session');
      setCustomerId(cid);
      setSessionToken(sessData.checkoutSessionToken);
      setCheckoutSessionId(sessData.checkoutSessionId);
      setStep('save-card-checkout');
    } catch (err) {
      setError(err.message || 'Failed to initialize checkout. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  // ── checkSavedCard: Get the customer and read the card's futureUsage back ─
  // The whole point of sending savePaymentMethodOptions on the upsell is that
  // it rewrites the stored card. The raw payment method is kept in the result
  // because the field that carries futureUsage is worth seeing verbatim rather
  // than trusting a guess at its name.
  const checkSavedCard = async () => {
    setCardCheck({ loading: true });
    try {
      const cid = customerId || loadCustomerId();
      if (!cid) throw new Error('No customer id on this page yet.');
      const res = await fetch(`${API_BASE}/customers/${cid}`);
      const data = await res.json();
      const cards = (data.paymentMethods || []).filter(pm => pm.type === 'CARD');
      setCardCheck({ loading: false, customerId: cid, cards });
    } catch (err) {
      setCardCheck({ loading: false, error: err.message || 'Lookup failed' });
    }
  };

  // ── handleUpsellPlaceOrder: submit locked session then /proceed ──────────
  const handleUpsellPlaceOrder = async () => {
    const upsellEl = document.querySelector('super-upsell-checkout');
    if (!upsellEl) return;
    setLoading(true);
    setError('');
    try {
      const b = billingRef.current;
      const customerInformation = {};
      if (b.firstName) customerInformation.firstName = b.firstName;
      if (b.lastName) customerInformation.lastName = b.lastName;
      if (b.email) customerInformation.email = b.email;
      if (b.phone) customerInformation.phoneNumber = b.phone;

      const result = await upsellEl.triggerUpsell({
        amount: PRODUCT.price,
        ...(Object.keys(customerInformation).length ? { customerInformation } : {}),
      });
      console.log('[Upsell] triggerUpsell result:', result);
      // Docs: only continue on an explicit SUCCESS. PENDING must not proceed.
      if (result?.status !== 'SUCCESS') {
        setError(result?.errorMessage || 'Something went wrong. No money has been taken from your account. Please try again.');
        setLoading(false);
        return;
      }
      const response = await fetch(`${API_BASE}/checkout-sessions/${checkoutSessionId}/proceed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: PRODUCT.price,
          email: billingRef.current.email,
          phone: billingRef.current.phone,
          externalReference: `UPSELL_ORDER_${Date.now()}`,
          upsellFlow: true,
          customerId,
          // Omitted entirely when blank — sending futureUsage: null would still
          // be sending savePaymentMethodOptions, which is not the same request.
          ...(upsellFutureUsage ? { futureUsage: upsellFutureUsage } : {}),
        }),
      });
      const proceedData = await response.json();
      handleProceedResponse(proceedData, upsellEl, 'Upsell');
    } catch (err) {
      console.error('[Upsell] error:', err);
      setError(err?.message || 'Communication error. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  // ── Custom wallet buttons: triggerApplePay / triggerGooglePay ────────────
  // Resolving only means the wallet sheet opened. The payment result arrives
  // via registerWalletsHandler, which runs /proceed with preferNativeActions.
  const handleTriggerWallet = async (wallet) => {
    setError('');
    const el = document.getElementById('flow-single-checkout');
    if (!el) return;
    const method = wallet === 'APPLE' ? 'triggerApplePay' : 'triggerGooglePay';
    if (typeof el[method] !== 'function') {
      setError(`${method}() is not available on the component yet.`);
      return;
    }
    try {
      console.log(`[SaveCard] calling ${method}()`);
      await el[method]();
      console.log(`[SaveCard] ${method}() resolved — sheet opened`);
    } catch (err) {
      // e.g. "registerWalletsHandler() must be called before triggering..."
      // or "Apple Pay / Google Pay is not available for this checkout."
      console.error(`[SaveCard] ${method}() failed:`, err);
      setError(err?.message || `${method}() failed.`);
    }
  };

  // ── handleSaveCardPlaceOrder: super-single-checkout el.submit then /proceed
  const handleSaveCardPlaceOrder = async () => {
    setLoading(true);
    setError('');
    try {
      const el = document.getElementById('flow-single-checkout');
      const result = await el.submit({ amount: checkoutAmount });
      console.log('[SaveCard] submit result:', result);
      // Docs: only continue on an explicit SUCCESS. PENDING must not proceed.
      if (result?.status !== 'SUCCESS') {
        setError(result?.errorMessage || 'Payment failed. Please try again.');
        setLoading(false);
        return;
      }
      const response = await fetch(`${API_BASE}/checkout-sessions/${checkoutSessionId}/proceed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: checkoutAmount,
          email: billingRef.current.email,
          phone: billingRef.current.phone,
          externalReference: `SAVECARD_ORDER_${Date.now()}`,
          wowcherFlow: true,
          customerId,
          futureUsage,
        }),
      });
      const proceedData = await response.json();
      handleProceedResponse(proceedData, el, 'SaveCard');
    } catch (err) {
      console.error('[SaveCard] error:', err);
      setError(err?.message || 'Communication error. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const primaryBtn = {
    width: '100%', padding: '16px', backgroundColor: '#000', color: '#fff',
    border: 'none', borderRadius: '8px', fontSize: '15px', fontWeight: '700', cursor: 'pointer',
  };
  const secondaryBtn = {
    padding: '12px 24px', backgroundColor: '#fff', color: '#333',
    border: '1px solid #ddd', borderRadius: '8px', fontSize: '14px', fontWeight: '600', cursor: 'pointer',
  };

  // ── FLOW SELECT ───────────────────────────────────────────────────────────
  if (step === 'flow-select') {
    return (
      <div className="layout-page">
        <div style={{ marginBottom: '24px' }}>
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: '6px',
            padding: '6px 14px', borderRadius: '20px', fontSize: '13px', fontWeight: '600',
            backgroundColor: '#e91e8c', color: '#fff',
          }}>
            ⚡ Checkout
          </span>
        </div>
        <h1 style={{ fontSize: '2rem', marginBottom: '8px' }}>Upsell Integration</h1>
        <p style={{ color: '#666', marginBottom: '32px', fontSize: '15px' }}>Choose the flow to simulate.</p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '20px', maxWidth: '700px' }}>
          {FLOWS.map(f => (
            <div
              key={f.id}
              onClick={() => {
                setFlow(f.id);
                setStep(f.id === 'save-card' ? 'display-select' : f.id === 'initial-pay' ? 'initial-pay' : 'basket');
              }}
              style={{
                padding: '28px', borderRadius: '16px', border: '2px solid #e0e0e0',
                cursor: 'pointer', backgroundColor: '#fff', transition: 'border-color 0.2s, box-shadow 0.2s',
              }}
              onMouseEnter={e => { e.currentTarget.style.borderColor = f.color; e.currentTarget.style.boxShadow = '0 4px 16px rgba(0,0,0,0.08)'; }}
              onMouseLeave={e => { e.currentTarget.style.borderColor = '#e0e0e0'; e.currentTarget.style.boxShadow = 'none'; }}
            >
              <div style={{ fontSize: '36px', marginBottom: '14px' }}>{f.emoji}</div>
              <div style={{ fontWeight: '700', fontSize: '17px', marginBottom: '8px' }}>{f.title}</div>
              <div style={{ fontSize: '13px', color: '#888', lineHeight: '1.5', marginBottom: '14px' }}>{f.description}</div>
              <span style={{ display: 'inline-block', padding: '3px 10px', borderRadius: '20px', backgroundColor: '#f5f5f5', fontSize: '11px', fontFamily: 'monospace', color: '#555' }}>
                {f.badge}
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ── INITIAL PAY OFF SESSION ───────────────────────────────────────────────
  // Previously its own page at /initial-pay. The component is self-contained,
  // so it is rendered whole here rather than unpicked into this page's step
  // machine — only the flow picker and the back link belong to this page.
  if (step === 'initial-pay') {
    return (
      <div>
        <div className="layout-page" style={{ paddingBottom: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '8px' }}>
            <FlowBadge flow="initial-pay" />
            <button onClick={() => { setFlow(null); setStep('flow-select'); }} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '13px', color: '#666', textDecoration: 'underline', padding: 0 }}>
              ← Change flow
            </button>
          </div>
        </div>
        <InitialPayOffSession />
      </div>
    );
  }

  // ── DISPLAY SELECT (save-card flow only) ──────────────────────────────────
  if (step === 'display-select') {
    return (
      <div className="layout-page">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
          <FlowBadge flow={flow} />
          <button onClick={() => setStep('flow-select')} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '13px', color: '#666', textDecoration: 'underline', padding: 0 }}>
            ← Change flow
          </button>
        </div>
        <h1 style={{ fontSize: '2rem', marginBottom: '8px' }}>Payment Display</h1>
        <p style={{ color: '#666', marginBottom: '24px', fontSize: '15px' }}>Choose which payment method to show in the checkout.</p>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', maxWidth: '800px' }}>
          {DISPLAY_OPTIONS.map(opt => (
            <div
              key={opt.value}
              onClick={() => { setPaymentToDisplay(opt.value); setStep('basket'); }}
              style={{
                padding: '24px', borderRadius: '14px', border: '2px solid #e0e0e0',
                cursor: 'pointer', backgroundColor: '#fff', transition: 'border-color 0.2s, box-shadow 0.2s',
              }}
              onMouseEnter={e => { e.currentTarget.style.borderColor = '#1976d2'; e.currentTarget.style.boxShadow = '0 4px 16px rgba(0,0,0,0.08)'; }}
              onMouseLeave={e => { e.currentTarget.style.borderColor = '#e0e0e0'; e.currentTarget.style.boxShadow = 'none'; }}
            >
              <div style={{ fontSize: '32px', marginBottom: '12px' }}>{opt.emoji}</div>
              <div style={{ fontWeight: '700', fontSize: '15px', marginBottom: '6px' }}>{opt.label}</div>
              <div style={{ fontSize: '13px', color: '#888', lineHeight: '1.4' }}>{opt.description}</div>
              <div style={{ marginTop: '12px', display: 'inline-block', padding: '3px 10px', borderRadius: '20px', backgroundColor: '#f5f5f5', fontSize: '11px', fontFamily: 'monospace', color: '#555' }}>
                {opt.value}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ── BASKET ────────────────────────────────────────────────────────────────
  if (step === 'basket') {
    const selectedOpt = DISPLAY_OPTIONS.find(o => o.value === paymentToDisplay);
    const backStep = flow === 'save-card' ? 'display-select' : 'flow-select';
    return (
      <div className="layout-page">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
          <FlowBadge flow={flow} />
          {selectedOpt && (
            <span style={{ fontSize: '13px', color: '#555', fontFamily: 'monospace', backgroundColor: '#f5f5f5', padding: '4px 10px', borderRadius: '20px' }}>
              {selectedOpt.emoji} {selectedOpt.value}
            </span>
          )}
          <button onClick={() => setStep(backStep)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '13px', color: '#666', textDecoration: 'underline', padding: 0 }}>
            ← Back
          </button>
        </div>

        <h1 style={{ fontSize: '1.8rem', marginBottom: '24px' }}>Your Basket</h1>

        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', padding: '20px', backgroundColor: '#fff', border: '1px solid #e0e0e0', borderRadius: '12px', marginBottom: '24px' }}>
          <span style={{ fontSize: '48px' }}>{PRODUCT.emoji}</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: '600', fontSize: '16px' }}>{PRODUCT.name}</div>
            <div style={{ fontSize: '14px', color: '#666', marginTop: '4px' }}>{PRODUCT.description}</div>
          </div>
          <div style={{ fontWeight: '700', fontSize: '18px' }}>{PRODUCT.priceDisplay}</div>
        </div>

        <div style={{ backgroundColor: '#f9f9f9', padding: '20px', borderRadius: '12px', marginBottom: '24px', maxWidth: '400px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px', color: '#666', marginBottom: '8px' }}>
            <span>Subtotal</span><span>{PRODUCT.priceDisplay}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px', color: '#4CAF50', marginBottom: '12px' }}>
            <span>Delivery</span><span>FREE</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: '700', fontSize: '17px', paddingTop: '12px', borderTop: '2px solid #333' }}>
            <span>Charge Amount</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontWeight: '400', fontSize: '14px', color: '#888' }}>{currencySymbol()}</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={(checkoutAmount / 100).toFixed(2)}
                onChange={e => setCheckoutAmount(Math.round(parseFloat(e.target.value || 0) * 100))}
                style={{ width: '90px', padding: '6px 10px', borderRadius: '6px', border: '2px solid #333', fontSize: '16px', fontWeight: '700', textAlign: 'right' }}
              />
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
          <button style={secondaryBtn} onClick={() => setStep(backStep)}>← Back</button>
          <button
            style={{ ...primaryBtn, width: 'auto', padding: '12px 32px', backgroundColor: flow === 'upsell' ? '#e91e8c' : '#1976d2' }}
            onClick={flow === 'upsell' ? handleUpsellProceed : handleSaveCardProceed}
            disabled={loading}
          >
            {loading ? 'Loading...' : 'Proceed to Checkout →'}
          </button>
        </div>

        {error && <p style={{ color: 'red', marginTop: '12px', fontSize: '14px' }}>{error}</p>}
      </div>
    );
  }

  // ── UPSELL CHECKOUT ───────────────────────────────────────────────────────
  if (step === 'upsell-checkout') {
    return (
      <div className="layout-page">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
          <FlowBadge flow={flow} />
          <button onClick={() => setStep('basket')} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '13px', color: '#666', textDecoration: 'underline', padding: 0 }}>
            ← Back
          </button>
        </div>

        <div style={{ maxWidth: '560px' }}>
          <h1 style={{ fontSize: '1.8rem', marginBottom: '8px' }}>Confirm Order</h1>
          <p style={{ color: '#666', fontSize: '14px', marginBottom: '28px' }}>
            Your saved card will be charged instantly — no card entry required.
          </p>

          {/* The upsell's own futureUsage. The session is already locked to the
              saved card, so this does not choose a card — it decides what this
              payment does to the card's stored futureUsage. */}
          <div style={{ marginBottom: '24px', padding: '12px 14px', borderRadius: '10px', backgroundColor: '#f9f9f9', border: '1px solid #e0e0e0' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', marginBottom: '6px' }}>
              <code>customer.savePaymentMethodOptions.futureUsage</code> on /proceed
            </div>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' }}>
              {[
                { value: '', label: 'not sent' },
                { value: 'ON_SESSION', label: 'ON_SESSION' },
                { value: 'OFF_SESSION', label: 'OFF_SESSION' },
              ].map(o => (
                <button
                  key={o.value || 'omit'}
                  onClick={() => setUpsellFutureUsage(o.value)}
                  style={{
                    padding: '6px 14px', borderRadius: '20px', fontSize: '12px', cursor: 'pointer',
                    fontFamily: 'monospace', border: '1px solid',
                    borderColor: upsellFutureUsage === o.value ? '#5C4BBC' : '#ddd',
                    backgroundColor: upsellFutureUsage === o.value ? '#5C4BBC' : '#fff',
                    color: upsellFutureUsage === o.value ? '#fff' : '#333',
                  }}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <p style={{ margin: 0, fontSize: '11px', color: '#666' }}>
              {upsellFutureUsage === 'OFF_SESSION'
                ? 'The shopper added VIP. savePaymentMethodOptions is sent and the card becomes OFF_SESSION once this payment succeeds, so renewals can be charged with the shopper absent.'
                : upsellFutureUsage === 'ON_SESSION'
                ? 'Sent as ON_SESSION — the card stays one-click only. Useful to confirm the value is written, not just that it changes.'
                : 'The shopper declined VIP. savePaymentMethodOptions is left out of /proceed altogether, so the card keeps the futureUsage it already had.'}
            </p>
            <p style={{ margin: '8px 0 0', fontSize: '11px', color: '#888' }}>
              Confirm the result with Get Payment Methods for this customer after the payment.
            </p>
            <button
              onClick={checkSavedCard}
              style={{
                marginTop: '10px', padding: '6px 12px', borderRadius: '6px', fontSize: '11px',
                cursor: 'pointer', border: '1px solid #5C4BBC', backgroundColor: '#fff', color: '#5C4BBC',
              }}
            >
              {cardCheck?.loading ? 'Checking…' : 'Check saved card'}
            </button>
            {cardCheck && !cardCheck.loading && (
              <div style={{ marginTop: '10px', fontSize: '11px' }}>
                {cardCheck.error && <span style={{ color: 'red' }}>{cardCheck.error}</span>}
                {cardCheck.cards && cardCheck.cards.length === 0 && <span style={{ color: '#666' }}>No cards on this customer.</span>}
                {(cardCheck.cards || []).map(pm => (
                  <pre key={pm.id} style={{ margin: '0 0 8px', padding: '8px', backgroundColor: '#fff', border: '1px solid #e0e0e0', borderRadius: '6px', overflowX: 'auto', fontSize: '10px', lineHeight: 1.45 }}>
{JSON.stringify(pm, null, 2)}
                  </pre>
                ))}
              </div>
            )}
          </div>

          {sessionToken && (
            <super-upsell-checkout
              key={sessionToken}
              amount={String(PRODUCT.price)}
              currency={getCurrency()}
              checkout-session-token={sessionToken}
            />
          )}

          <div style={{ backgroundColor: '#f9f9f9', borderRadius: '12px', border: '1px solid #e0e0e0', overflow: 'hidden', marginBottom: '28px' }}>
            <div style={{ padding: '14px 20px', fontWeight: '700', fontSize: '13px', borderBottom: '1px solid #e0e0e0', backgroundColor: '#f0f0f0' }}>
              Order Summary
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '12px 20px', fontSize: '14px', borderBottom: '1px solid #f0f0f0' }}>
              <span>{PRODUCT.emoji} {PRODUCT.name}</span>
              <span style={{ fontWeight: '600' }}>{PRODUCT.priceDisplay}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', padding: '14px 20px', fontSize: '15px', fontWeight: '700' }}>
              <span>Total</span><span>{PRODUCT.priceDisplay}</span>
            </div>
          </div>

          <button
            onClick={handleUpsellPlaceOrder}
            disabled={loading}
            style={{
              ...primaryBtn, backgroundColor: '#e91e8c',
              opacity: loading ? 0.7 : 1, cursor: loading ? 'not-allowed' : 'pointer',
            }}
          >
            {loading ? 'Processing...' : `⚡ Place Order — ${PRODUCT.priceDisplay}${cardLast4 ? ' (•••• ' + cardLast4 + ')' : ''}`}
          </button>

          {error && <p style={{ color: 'red', marginTop: '12px', fontSize: '14px' }}>{error}</p>}
        </div>
      </div>
    );
  }

  // ── SAVE CARD CHECKOUT ────────────────────────────────────────────────────
  if (step === 'save-card-checkout') {
    const selectedOpt = DISPLAY_OPTIONS.find(o => o.value === paymentToDisplay);
    return (
      <div className="layout-page">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
          <FlowBadge flow={flow} />
          {selectedOpt && (
            <span style={{ fontSize: '13px', color: '#555', fontFamily: 'monospace', backgroundColor: '#f5f5f5', padding: '4px 10px', borderRadius: '20px' }}>
              {selectedOpt.emoji} {selectedOpt.value}
            </span>
          )}
          <button onClick={() => setStep('basket')} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: '13px', color: '#666', textDecoration: 'underline', padding: 0 }}>
            ← Back
          </button>
        </div>

        <div style={{ maxWidth: '560px' }}>
          <h1 style={{ fontSize: '1.8rem', marginBottom: '8px' }}>Checkout</h1>
          <p style={{ color: '#666', fontSize: '14px', marginBottom: '16px' }}>
            Complete your payment — your card will be saved for future purchases.
          </p>

          <div style={{ marginBottom: '24px', padding: '12px 14px', borderRadius: '10px', backgroundColor: '#f9f9f9', border: '1px solid #e0e0e0' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', marginBottom: '6px' }}>
              <code>savePaymentMethodOptions.futureUsage</code>
            </div>
            <div style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
              {['OFF_SESSION', 'ON_SESSION'].map(v => (
                <button
                  key={v}
                  onClick={() => setFutureUsage(v)}
                  style={{
                    padding: '6px 14px', borderRadius: '20px', fontSize: '12px', cursor: 'pointer',
                    fontFamily: 'monospace', border: '1px solid',
                    borderColor: futureUsage === v ? '#000' : '#ddd',
                    backgroundColor: futureUsage === v ? '#000' : '#fff',
                    color: futureUsage === v ? '#fff' : '#333',
                  }}
                >
                  {v}
                </button>
              ))}
            </div>
            <p style={{ margin: 0, fontSize: '11px', color: '#666' }}>
              {futureUsage === 'OFF_SESSION'
                ? 'Stored for merchant-initiated charges, shopper absent. Every saved card on this account is currently OFF_SESSION.'
                : 'The one-click case — shopper present. Use this to test whether a returning customer sees their saved card in the component.'}
            </p>
          </div>

          <super-single-checkout
            ref={el => { if (el) { el.paymentToDisplay = paymentToDisplay; el.displayAuth = displayAuth; el.supportCreditPopup = supportCreditPopup; } }}
            id="flow-single-checkout"
            key={sessionToken}
            amount={checkoutAmount}
            checkout-session-token={sessionToken}
            currency={getCurrency()}
            support-credit-popup={String(supportCreditPopup)}
            {...(hidePostCode ? { 'hide-post-code': 'true' } : {})}
          />

          {isSingleSdkReady && (
            <button
              onClick={handleSaveCardPlaceOrder}
              disabled={loading || (paymentToDisplay === 'CARD' && !isCardValid)}
              style={{
                ...primaryBtn, marginTop: '20px', backgroundColor: '#1976d2',
                opacity: (loading || (paymentToDisplay === 'CARD' && !isCardValid)) ? 0.4 : 1,
                cursor: (loading || (paymentToDisplay === 'CARD' && !isCardValid)) ? 'not-allowed' : 'pointer',
              }}
            >
              {loading ? 'Processing...' : `Place Order — ${PRODUCT.priceDisplay}`}
            </button>
          )}

          {isSingleSdkReady && (
            <div style={{ marginTop: '20px', paddingTop: '18px', borderTop: '1px solid #e0e0e0' }}>
              <div style={{ fontSize: '13px', fontWeight: '700', marginBottom: '4px' }}>Custom wallet buttons</div>
              <p style={{ fontSize: '12px', color: '#666', margin: '0 0 10px' }}>
                Your own buttons calling <code>triggerApplePay()</code> / <code>triggerGooglePay()</code>
                {' '}on the component, instead of the SDK-rendered ones. The result arrives via the
                wallets handler, which proceeds with <code>preferNativeActions: true</code> (no redirect).
              </p>
              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  onClick={() => handleTriggerWallet('APPLE')}
                  disabled={loading}
                  style={{
                    flex: 1, padding: '12px', borderRadius: '8px', border: 'none',
                    backgroundColor: '#000', color: '#fff', fontSize: '14px', fontWeight: '600',
                    cursor: loading ? 'not-allowed' : 'pointer', opacity: loading ? 0.5 : 1,
                  }}
                >
                  🍎 Apple Pay
                </button>
                <button
                  onClick={() => handleTriggerWallet('GOOGLE')}
                  disabled={loading}
                  style={{
                    flex: 1, padding: '12px', borderRadius: '8px', border: '1px solid #ddd',
                    backgroundColor: '#fff', color: '#333', fontSize: '14px', fontWeight: '600',
                    cursor: loading ? 'not-allowed' : 'pointer', opacity: loading ? 0.5 : 1,
                  }}
                >
                  🔵 Google Pay
                </button>
              </div>
            </div>
          )}

          {error && <p style={{ color: 'red', marginTop: '12px', fontSize: '14px' }}>{error}</p>}
        </div>
      </div>
    );
  }

  return null;
};

export default UpsellCheckout;
