import React, { useState, useEffect, useRef, useCallback } from 'react';
import { getCurrency, money } from '../currency';
import { proceedAddressFields } from '../walletAddress';

const API_BASE = process.env.REACT_APP_BACKEND_URL || '';

const SUPER = {
  purple: '#5C4BBC',
  ink: '#1E0032',
  border: '#e0e0e0',
  muted: '#666',
};

const PRODUCT = {
  name: 'Super Noise-Cancelling Headphones',
  price: 4999,
  emoji: '🎧',
};

const NEXT_DAY_DELIVERY = 499;

// Every section is a <super-single-checkout> pointed at the SAME checkout
// session token. payment-to-display decides what that instance renders; the
// bundle's own enum accepts all six values, though the Express Wallets page
// only documents EXPRESS_WALLETS.
//
// Three different ways the shopper starts a payment, one per section:
//
//   ownButton  — the page renders Place Order and calls submit({ amount }).
//   trigger    — the page renders a button and calls triggerApplePay() /
//                triggerGooglePay() on the element. The dedicated APPLE_PAY and
//                GOOGLE_PAY modes hide the wallet's own button and put the
//                pay-button slot in its place, so nothing opens the sheet
//                unless you ask for it. Without a button here the shopper only
//                has the component's "pay another way" link, which leaves the
//                page for the hosted web flow.
//   neither    — EXPRESS_WALLETS, where Super renders Apple's and Google's own
//                buttons and owns the click.
//
// Every section still needs registerWalletsHandler: it is what receives the
// result, and it is also what sets the SDK's expressWalletsSupported flag —
// triggerApplePay() throws without it.
const SECTIONS = [
  { id: 'card',      display: 'CARD',        title: 'Card',       emoji: '💳', ownButton: true },
  { id: 'applepay',  display: 'APPLE_PAY',   title: 'Apple Pay',  emoji: '🍎', trigger: 'triggerApplePay' },
  { id: 'googlepay', display: 'GOOGLE_PAY',  title: 'Google Pay', emoji: '🔵', trigger: 'triggerGooglePay' },
  { id: 'bnpl',      display: 'BNPL',        title: 'Pay Later',  emoji: '🛒', ownButton: true },
];

const EXPRESS = { id: 'express', display: 'EXPRESS_WALLETS', title: 'Express checkout', emoji: '⚡' };

const ALL_SECTIONS = [EXPRESS, ...SECTIONS];

const elementId = (id) => `ssc-${id}`;

// ── ?test=cardhandler ──────────────────────────────────────────────────────
// The card component normally gets no wallet handler: it has its own Place
// Order button and goes through submit(). The question this mode exists to
// answer is whether registering one on it anyway brings Apple Pay and Google
// Pay buttons back inside the card component, on an account where
// config_checkout_hide_card_express_wallets is on.
//
// With ?test=cardhandler the registration happens only when you press the
// button. Add &cardOnLoad=1 and it happens during the normal registration
// pass instead, alongside the other components — in case the flag is read
// once at mount and a later call is too late to change anything.
const readTestMode = () => {
  try {
    return new URLSearchParams(window.location.search).get('test') === 'cardhandler'
      ? 'cardhandler'
      : null;
  } catch (e) {
    return null;
  }
};

const readCardOnLoad = () => {
  try {
    return new URLSearchParams(window.location.search).get('cardOnLoad') === '1';
  } catch (e) {
    return false;
  }
};

// Anything whose tag, id, class or label looks like a wallet button. The SDK
// renders these inside nested shadow roots, so the scan walks into every
// shadowRoot it meets.
const WALLET_HINTS = ['apple-pay', 'applepay', 'google-pay', 'googlepay', 'gpay'];

const looksLikeWalletButton = (el) => {
  const tag = el.tagName.toLowerCase();
  const attrs = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''} ${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('part') || ''}`.toLowerCase();
  return WALLET_HINTS.some(hint => tag.includes(hint) || attrs.includes(hint));
};

const isVisible = (el) => {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};

// Returns { visible, hidden, iframes } describing what the card component
// currently contains.
//
// The honest caveat, and the reason the size probe below exists: the card
// component renders its payment UI inside a cross-origin iframe on
// web-checkout.*.superpayments.com. Nothing inside that iframe is readable
// from this page, so this scan can only see wallet buttons the SDK puts in
// the component's own shadow DOM. "no visible wallet buttons" therefore means
// "none outside the iframe", never "definitely none" — the authoritative
// check is looking at the page.
const scanForWalletButtons = (root, depth = 0, found = { visible: [], hidden: [], iframes: 0 }) => {
  if (!root || depth > 10) return found;
  root.querySelectorAll('*').forEach((el) => {
    if (el.tagName.toLowerCase() === 'iframe') found.iframes += 1;
    if (looksLikeWalletButton(el)) {
      const label = `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}`;
      (isVisible(el) ? found.visible : found.hidden).push(label);
    }
    if (el.shadowRoot) scanForWalletButtons(el.shadowRoot, depth + 1, found);
  });
  return found;
};

// Wallet buttons appearing inside the component would make it taller, so the
// rendered height is a readable proxy for what the DOM scan cannot reach.
// Compare the number across a register call, and against the express
// component, which is the same SDK component with wallets switched on.
const measure = (el) => {
  if (!el) return 'not found';
  const own = Math.round(el.getBoundingClientRect().height);
  const frames = [...(el.shadowRoot || el).querySelectorAll('iframe')]
    .map(f => Math.round(f.getBoundingClientRect().height));
  return `height ${own}px${frames.length ? `, iframe(s) ${frames.join('/')}px` : ''}`;
};

const describeWalletButtons = (el) => {
  if (!el) return 'card component not found';
  const found = scanForWalletButtons(el.shadowRoot || el);
  const parts = [];
  parts.push(found.visible.length
    ? `VISIBLE wallet buttons: ${found.visible.join(', ')}`
    : 'no wallet buttons in the component\'s own DOM');
  if (found.hidden.length) parts.push(`present but not rendered: ${found.hidden.join(', ')}`);
  parts.push(`card ${measure(el)}`);
  parts.push(`express ${measure(document.getElementById(elementId('express')))}`);
  if (found.iframes) {
    parts.push(`${found.iframes} cross-origin iframe(s) — contents unreadable, so judge by eye and by the heights above`);
  }
  return parts.join(' | ');
};

const SingleSessionCheckout = () => {
  const [sessionToken, setSessionToken] = useState(null);
  const [checkoutSessionId, setCheckoutSessionId] = useState(null);
  const [sessionError, setSessionError] = useState('');
  const [nextDay, setNextDay] = useState(false);
  const [busySection, setBusySection] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [log, setLog] = useState([]);
  const [testMode] = useState(readTestMode);
  const [cardOnLoad] = useState(readCardOnLoad);

  // The handler factory, lifted out of the effect so the test buttons can make
  // the card component exactly the same handler the others got.
  const makeHandlerRef = useRef(null);

  const total = PRODUCT.price + (nextDay ? NEXT_DAY_DELIVERY : 0);

  // Handlers registered on the components close over whatever the amount was
  // when they were registered, so they read it from a ref instead.
  const totalRef = useRef(total);
  totalRef.current = total;

  const sessionIdRef = useRef(null);
  sessionIdRef.current = checkoutSessionId;

  // registerWalletsHandler attaches a listener to window, not to the element,
  // so one wallet confirmation reaches every section that registered one. The
  // first handler to see it takes the payment and the rest stand down —
  // without this the same session gets three /proceed calls from one tap.
  const proceedClaimed = useRef(false);

  const addLog = useCallback((msg) => {
    const line = `${new Date().toLocaleTimeString()} — ${msg}`;
    console.log(`[SingleSession] ${msg}`);
    setLog(prev => [...prev.slice(-40), line]);
  }, []);

  // ── One session for the whole page ────────────────────────────────────────
  const sessionRequested = useRef(false);

  useEffect(() => {
    // React 18's StrictMode runs effects twice in development. Without this
    // guard the page would create two sessions and quietly use the second,
    // which is the one thing this page exists to disprove.
    if (sessionRequested.current) return;
    sessionRequested.current = true;
    (async () => {
      try {
        const res = await fetch(`${API_BASE}/checkout-sessions`, { method: 'POST' });
        const data = await res.json();
        if (data.checkoutSessionToken) {
          setSessionToken(data.checkoutSessionToken);
          setCheckoutSessionId(data.checkoutSessionId);
          addLog(`session created: ${data.checkoutSessionId}`);
          addLog(`one token shared by all ${ALL_SECTIONS.length} components`);
          if (readTestMode() === 'cardhandler') {
            setTimeout(() => {
              addLog(`baseline, card on load${readCardOnLoad() ? ' (handler registered on load)' : ' (no handler)'} → ${describeWalletButtons(document.getElementById(elementId('card')))}`);
            }, 2500);
          }
        } else {
          setSessionError(data.detail || data.error || 'Failed to create session');
        }
      } catch (err) {
        setSessionError(err.message);
      }
    })();
  }, [addLog]);

  // ── Wallet handler registration ───────────────────────────────────────────
  // One handler per component that can produce a wallet payment. Registering
  // is also what sets the SDK's page-wide expressWalletsSupported flag, which
  // triggerApplePay() and triggerGooglePay() check before they open a sheet —
  // so unregistering any one of these would disable the trigger buttons on
  // every component. They stay registered for the life of the page.
  useEffect(() => {
    if (!sessionToken || !checkoutSessionId) return undefined;
    proceedClaimed.current = false;

    const makeHandler = (section, el) => async (event) => {
      const detail = event.detail || {};
      addLog(`wallet result (${detail.type || 'unknown wallet'}) → "${section}"`);
      if (proceedClaimed.current) {
        addLog(`${section}: wallet result ignored — another handler already claimed it`);
        return;
      }
      proceedClaimed.current = true;
      addLog(`${section}: proceeding ${money(totalRef.current)} on session ${sessionIdRef.current}`);
      await runProceed({
        section,
        amount: totalRef.current,
        extra: proceedAddressFields(detail),
        el,
      });
    };

    makeHandlerRef.current = makeHandler;

    // The card section is in this list only under ?test=cardhandler&cardOnLoad=1.
    // Everywhere else it is left alone, exactly as before.
    const walletSections = ALL_SECTIONS.filter(s => !s.ownButton);
    if (testMode === 'cardhandler' && cardOnLoad) {
      const card = ALL_SECTIONS.find(s => s.id === 'card');
      if (card) walletSections.push(card);
    }
    const registered = new Set();

    const interval = setInterval(() => {
      walletSections.forEach((section) => {
        if (registered.has(section.id)) return;
        const el = document.getElementById(elementId(section.id));
        if (typeof el?.registerWalletsHandler !== 'function') return;
        registered.add(section.id);
        addLog(`${section.id}: wallet handler registered`);
        el.registerWalletsHandler(makeHandler(section.id, el));
      });
      if (registered.size === walletSections.length) clearInterval(interval);
    }, 200);

    return () => clearInterval(interval);
    // runProceed is stable for the life of the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionToken, checkoutSessionId, testMode, cardOnLoad, addLog]);

  // ── Card handler test controls ────────────────────────────────────────────
  // Every register/unregister is followed by a look at what the card component
  // actually contains, now and two seconds later, because the component may
  // re-render after the call rather than during it.
  const probeCard = (label) => {
    const el = document.getElementById(elementId('card'));
    addLog(`${label} → ${describeWalletButtons(el)}`);
    setTimeout(() => {
      addLog(`${label} (after 2s) → ${describeWalletButtons(document.getElementById(elementId('card')))}`);
    }, 2000);
  };

  const registerOnCard = () => {
    const el = document.getElementById(elementId('card'));
    if (typeof el?.registerWalletsHandler !== 'function') {
      addLog('card: registerWalletsHandler() is not available on the component');
      return;
    }
    if (!makeHandlerRef.current) {
      addLog('card: no handler to register yet — wait for the session');
      return;
    }
    el.registerWalletsHandler(makeHandlerRef.current('card', el));
    addLog('card handler registered');
    probeCard('card after register');
  };

  const unregisterOnCard = () => {
    const el = document.getElementById(elementId('card'));
    if (typeof el?.unregisterWalletHandler !== 'function') {
      addLog('card: unregisterWalletHandler() is not available on the component');
      return;
    }
    el.unregisterWalletHandler();
    addLog('card handler unregistered');
    // Worth remembering while reading the result: this also clears the SDK's
    // page-wide expressWalletsSupported flag, so the trigger buttons in the
    // Apple Pay and Google Pay sections will stop working until something
    // registers again.
    addLog('note: unregistering also clears the page-wide wallet flag — the Apple Pay / Google Pay trigger buttons will now fail until a handler is registered again');
    probeCard('card after unregister');
  };

  const reloadWithCardOnLoad = () => {
    window.location.search = '?test=cardhandler&cardOnLoad=1';
  };

  // ── The delivery toggle ───────────────────────────────────────────────────
  // §3.2 is a submit-time mechanism: the new amount rides along on
  // submit({ amount }), which the card and Pay Later sections below do. The
  // wallet sections render Apple's and Google's own buttons, so there is no
  // submit() call of ours to carry it — those go through updateAmount(), which
  // the element exposes alongside submit(). Either way /proceed sends the real
  // total, which is what is actually charged.
  const handleToggleNextDay = (checked) => {
    setNextDay(checked);
    const newTotal = PRODUCT.price + (checked ? NEXT_DAY_DELIVERY : 0);
    addLog(`next day delivery ${checked ? 'added' : 'removed'} → total ${money(newTotal)}`);

    ALL_SECTIONS.forEach((section) => {
      const el = document.getElementById(elementId(section.id));
      if (typeof el?.updateAmount === 'function') {
        el.updateAmount(newTotal);
      }
    });
    addLog(`updateAmount(${newTotal}) called on every component — no session refetch`);
  };

  // ── Proceed, always against the one session ───────────────────────────────
  const runProceed = async ({ section, amount, extra = {}, el }) => {
    setErrorMessage('');
    setBusySection(section);
    try {
      const res = await fetch(`${API_BASE}/checkout-sessions/${sessionIdRef.current}/proceed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount,
          externalReference: `SINGLE_SESSION_${Date.now()}`,
          preferNativeActions: true,
          ...extra,
        }),
      });
      const data = await res.json();
      addLog(`${section}: proceed responded (${data.nativeNextAction ? 'nativeNextAction' : data.redirectUrl ? 'redirectUrl' : 'no action'})`);

      if (data.nativeNextAction && typeof el?.handleNextAction === 'function') {
        const result = await el.handleNextAction(data.nativeNextAction);
        if (result.status === 'SUCCESS' && result.redirectUrl) {
          addLog(`✅ session ${sessionIdRef.current} — SUCCESS after native next action, handled by "${section}"`);
          window.location.href = result.redirectUrl;
          return;
        }
        throw new Error(result.errorMessage || 'Authentication failed.');
      }
      if (data.redirectUrl) {
        addLog(`✅ session ${sessionIdRef.current} — SUCCESS, handled by "${section}", redirecting`);
        window.location.href = data.redirectUrl;
        return;
      }
      throw new Error(data.detail || data.error || 'Proceed returned no redirect.');
    } catch (err) {
      proceedClaimed.current = false;
      setErrorMessage(err.message);
      addLog(`❌ session ${sessionIdRef.current} — FAILED in "${section}": ${err.message}`);
    } finally {
      setBusySection(null);
    }
  };

  // ── Place Order for the sections whose button is ours ──────────────────────
  const handlePlaceOrder = async (section) => {
    const el = document.getElementById(elementId(section.id));
    if (typeof el?.submit !== 'function') {
      setErrorMessage('The component is not ready yet.');
      return;
    }
    setErrorMessage('');
    setBusySection(section.id);
    try {
      addLog(`${section.id}: submit({ amount: ${total} })`);
      const result = await el.submit({ amount: total });
      if (result.status === 'FAILURE') {
        throw new Error(result.errorMessage || 'Something went wrong. No money has been taken from your account.');
      }
      if (result.status !== 'SUCCESS') {
        addLog(`${section.id}: submit returned ${result.status}`);
        return;
      }
      proceedClaimed.current = true;
      await runProceed({ section: section.id, amount: total, el });
    } catch (err) {
      setErrorMessage(err.message);
      addLog(`${section.id}: submit failed — ${err.message}`);
    } finally {
      setBusySection(null);
    }
  };

  // ── Open a wallet sheet in the dedicated APPLE_PAY / GOOGLE_PAY modes ────
  // Resolving only means the sheet opened. The payment itself comes back
  // through registerWalletsHandler, which is what calls /proceed — so there is
  // deliberately no proceed here.
  const handleTriggerWallet = async (section) => {
    const el = document.getElementById(elementId(section.id));
    if (typeof el?.[section.trigger] !== 'function') {
      setErrorMessage(`${section.trigger}() is not available on the component yet.`);
      return;
    }
    setErrorMessage('');
    try {
      addLog(`${section.id}: ${section.trigger}({ amount: ${total} })`);
      await el[section.trigger]({ amount: total });
      addLog(`${section.id}: sheet opened`);
    } catch (err) {
      // "registerWalletsHandler() must be called before triggering..." or
      // "Apple Pay / Google Pay is not available for this checkout." — the
      // second is what a browser without that wallet gives you.
      setErrorMessage(err.message);
      addLog(`${section.id}: ${section.trigger}() failed — ${err.message}`);
    }
  };

  // Every prop goes on as a JSX attribute. The component validates on connect
  // and throws if any required one is missing, and a React ref callback runs
  // after the element is in the DOM — too late, intermittently. Setting
  // paymentToDisplay from a ref worked about half the time; as an attribute it
  // is there before the element is inserted.
  //
  // amount is PRODUCT.price on every instance and never changes: re-rendering
  // with a new amount refetches the checkout session, which §3.2 exists to
  // avoid. The delivery total travels by submit({ amount }) / trigger / updateAmount().
  const renderComponent = (section) => (
    <super-single-checkout
      id={elementId(section.id)}
      key={section.id}
      amount={PRODUCT.price}
      currency={getCurrency()}
      checkout-session-token={sessionToken}
      payment-to-display={section.display}
      display-auth="false"
      support-credit-popup="true"
      style={{ display: 'block' }}
    />
  );

  const sectionBox = {
    border: `1px solid ${SUPER.border}`,
    borderRadius: '12px',
    padding: '16px',
    marginBottom: '16px',
    backgroundColor: '#fff',
  };

  return (
    <div style={{ maxWidth: '640px', margin: '0 auto', padding: '24px 16px 60px', fontFamily: 'system-ui, sans-serif', color: SUPER.ink }}>
      <h1 style={{ fontSize: '22px', marginBottom: '4px' }}>One Session, Many Components</h1>
      <p style={{ fontSize: '13px', color: SUPER.muted, marginTop: 0 }}>
        Five <code>&lt;super-single-checkout&gt;</code> instances, one checkout session token
        between them. Pay from any of them and the same session is the one that proceeds.
      </p>

      {sessionError && (
        <p style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#fdecea', color: '#c0392b', fontSize: '13px' }}>
          {sessionError}
        </p>
      )}

      <div style={{ ...sectionBox, borderColor: SUPER.purple }}>
        <p style={{ margin: '0 0 4px', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.06em', color: SUPER.muted }}>
          Checkout session
        </p>
        <code style={{ fontSize: '12px', wordBreak: 'break-all' }}>
          {checkoutSessionId || 'creating…'}
        </code>
      </div>

      {testMode === 'cardhandler' && (
        <div style={{ ...sectionBox, borderColor: '#8e44ad', backgroundColor: '#f6eefb' }}>
          <p style={{ margin: '0 0 4px', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.06em', color: SUPER.muted }}>
            Test mode — wallet handler on the card component
          </p>
          <p style={{ margin: '0 0 10px', fontSize: '12px' }}>
            Does registering a wallet handler on the <strong>card</strong> component bring Apple Pay
            and Google Pay buttons back inside it, with
            <code> config_checkout_hide_card_express_wallets</code> on for this account? Every
            register and unregister below is followed by a scan of the card component, immediately
            and again two seconds later.
            {cardOnLoad && <strong> cardOnLoad=1 is active — the card got a handler at page load.</strong>}
          </p>
          <ol style={{ margin: '0 0 12px 18px', padding: 0, fontSize: '12px', lineHeight: 1.6 }}>
            <li>Load this page without <code>cardOnLoad</code> and confirm the wallet buttons are
                <strong> not</strong> shown inside the card component.</li>
            <li>Click <strong>Register handler on CARD</strong>. Do they appear?</li>
            <li>Click <strong>Reload with card handler on load</strong>. Do they show on page load?</li>
            <li>Each time, check the express section at the top still looks and works as normal.</li>
          </ol>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {[
              { label: 'Register handler on CARD', onClick: registerOnCard },
              { label: 'Unregister handler on CARD', onClick: unregisterOnCard },
              { label: 'Reload with card handler on load', onClick: reloadWithCardOnLoad },
            ].map(btn => (
              <button
                key={btn.label}
                onClick={btn.onClick}
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid #8e44ad',
                  backgroundColor: '#fff',
                  color: '#8e44ad',
                  fontWeight: 600,
                  fontSize: '12px',
                  cursor: 'pointer',
                }}
              >
                {btn.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ── Express wallets, at the top of the page ── */}
      <div style={sectionBox}>
        <h2 style={{ fontSize: '14px', margin: '0 0 10px' }}>{EXPRESS.emoji} {EXPRESS.title}</h2>
        <p style={{ margin: '0 0 12px', fontSize: '12px', color: SUPER.muted }}>
          <code>payment-to-display="EXPRESS_WALLETS"</code>. Buying from here skips the rest of
          the page, and charges whatever the delivery toggle below is set to.
        </p>
        {sessionToken && renderComponent(EXPRESS)}
      </div>

      {/* ── The basket ── */}
      <div style={sectionBox}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <span style={{ fontSize: '32px' }}>{PRODUCT.emoji}</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: '14px' }}>{PRODUCT.name}</div>
            <div style={{ fontSize: '13px', color: SUPER.muted }}>{money(PRODUCT.price)}</div>
          </div>
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '14px', padding: '10px 12px', borderRadius: '8px', backgroundColor: nextDay ? '#f3f1fb' : '#fafafa', border: `1px solid ${nextDay ? SUPER.purple : SUPER.border}`, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={nextDay}
            onChange={e => handleToggleNextDay(e.target.checked)}
          />
          <span style={{ flex: 1, fontSize: '13px' }}>Next day delivery</span>
          <span style={{ fontSize: '13px', fontWeight: 600 }}>+{money(NEXT_DAY_DELIVERY)}</span>
        </label>

        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '14px', paddingTop: '12px', borderTop: `1px solid ${SUPER.border}`, fontWeight: 700 }}>
          <span>Total</span>
          <span>{money(total)}</span>
        </div>
        <p style={{ margin: '8px 0 0', fontSize: '11px', color: SUPER.muted }}>
          The components were mounted at {money(PRODUCT.price)} and never re-rendered. The new
          total reaches card and Pay Later through <code>submit({'{ amount }'})</code>, the two
          dedicated wallet sections through <code>triggerApplePay({'{ amount }'})</code>, and the
          express buttons — the only ones Super itself owns — through <code>updateAmount()</code>.
        </p>
      </div>

      {/* ── One section per payment method ── */}
      {SECTIONS.map(section => (
        <div key={section.id} style={sectionBox}>
          <h2 style={{ fontSize: '14px', margin: '0 0 10px' }}>{section.emoji} {section.title}</h2>
          <p style={{ margin: '0 0 12px', fontSize: '12px', color: SUPER.muted }}>
            <code>payment-to-display="{section.display}"</code>
            {section.trigger && ' — the wallet’s own button is hidden in this mode, so the button below calls '}
            {section.trigger && <code>{section.trigger}()</code>}
          </p>
          {sessionToken && renderComponent(section)}
          {(section.ownButton || section.trigger) && (
            <button
              onClick={() => (section.trigger ? handleTriggerWallet(section) : handlePlaceOrder(section))}
              disabled={busySection !== null}
              style={{
                width: '100%',
                marginTop: '12px',
                padding: '14px',
                borderRadius: '8px',
                border: 'none',
                backgroundColor: SUPER.purple,
                color: '#fff',
                fontWeight: 700,
                fontSize: '14px',
                cursor: busySection ? 'not-allowed' : 'pointer',
                opacity: busySection ? 0.5 : 1,
              }}
            >
              {busySection === section.id
                ? 'Processing…'
                : section.trigger
                  ? `${section.emoji} Pay with ${section.title} — ${money(total)}`
                  : `Place Order — ${money(total)}`}
            </button>
          )}
        </div>
      ))}

      {errorMessage && (
        <p style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#fdecea', color: '#c0392b', fontSize: '13px' }}>
          {errorMessage}
        </p>
      )}

      {/* ── Debug log ── */}
      <div style={{ ...sectionBox, backgroundColor: '#1a1a1a', color: '#9fe870', fontFamily: 'monospace', fontSize: '11px' }}>
        <div style={{ color: '#fff', marginBottom: '8px', fontWeight: 700 }}>Log</div>
        {log.length === 0 ? <div style={{ color: '#888' }}>waiting…</div> : log.map((line, i) => (
          <div key={i} style={{ whiteSpace: 'pre-wrap', marginBottom: '2px' }}>{line}</div>
        ))}
      </div>
    </div>
  );
};

export default SingleSessionCheckout;
