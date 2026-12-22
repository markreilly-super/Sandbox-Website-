import React, { useState, useEffect, useRef, useCallback } from 'react';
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

const money = (minor) => `£${(minor / 100).toFixed(2)}`;

// Two ways of wiring the wallet handler, chosen with ?handler= on the URL.
//
//   per-widget   (default) — registerWalletsHandler on each component that can
//                            produce a wallet payment. What the page has always
//                            done, and what the docs describe.
//   queryselector          — registered once, on document.querySelector(
//                            'super-single-checkout'), which is whichever
//                            component happens to be first in the DOM: the
//                            express one. Deliberately wrong. It reproduces a
//                            merchant's bug, where the result of a payment the
//                            customer started in one component is handled as
//                            though it came from another.
const HANDLER_MODES = {
  'per-widget': 'per-widget',
  queryselector: 'querySelector (bug repro)',
};

const readHandlerMode = () => {
  try {
    const param = new URLSearchParams(window.location.search).get('handler');
    return param === 'queryselector' ? 'queryselector' : 'per-widget';
  } catch (e) {
    return 'per-widget';
  }
};

// A separate switch from ?handler=, turned on with ?test=unregister. It adds
// controls for calling unregisterWalletHandler() on one component at a time,
// to answer whether that call is scoped to the element it is made on or to
// every component sharing the page and session. Off, the page behaves exactly
// as it did before.
const readTestMode = () => {
  try {
    return new URLSearchParams(window.location.search).get('test') === 'unregister'
      ? 'unregister'
      : null;
  } catch (e) {
    return null;
  }
};

const safeJson = (value) => {
  if (value === undefined || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch (e) {
    return String(value);
  }
};

const SingleSessionCheckout = () => {
  const [sessionToken, setSessionToken] = useState(null);
  const [checkoutSessionId, setCheckoutSessionId] = useState(null);
  const [sessionError, setSessionError] = useState('');
  const [nextDay, setNextDay] = useState(false);
  const [busySection, setBusySection] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [log, setLog] = useState([]);
  const [handlerMode] = useState(readHandlerMode);
  const [testMode] = useState(readTestMode);

  // What we believe about each component's handler, from the calls this page
  // has made: true registered, false unregistered, undefined never registered.
  // It is our own bookkeeping — the SDK exposes no way to ask.
  const [handlerStatus, setHandlerStatus] = useState({});

  // The handler function each component was given, kept so "Re-register all"
  // can hand back the same one rather than a fresh closure.
  const handlerRegistry = useRef({});

  const total = PRODUCT.price + (nextDay ? NEXT_DAY_DELIVERY : 0);

  // Which component the customer last touched. Pointer events are composed, so
  // a click on Super's own Apple Pay button inside a shadow root still reaches
  // the section wrapper and tells us where the payment started. Without it
  // there is no way to say which component a wallet result belongs to, which is
  // the whole point of the comparison.
  const clickedSection = useRef(null);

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
        } else {
          setSessionError(data.detail || data.error || 'Failed to create session');
        }
      } catch (err) {
        setSessionError(err.message);
      }
    })();
  }, [addLog]);

  // ── Wallet handler registration ───────────────────────────────────────────
  // The only difference between the two modes is which element(s) this effect
  // calls registerWalletsHandler on. Everything else — one session, five
  // components, the same amount updates — is identical, so a side-by-side run
  // isolates the merchant's bug.
  useEffect(() => {
    if (!sessionToken || !checkoutSessionId) return undefined;
    proceedClaimed.current = false;
    clickedSection.current = null;
    addLog(`handler mode: ${HANDLER_MODES[handlerMode]}`);

    handlerRegistry.current = {};
    setHandlerStatus({});

    // In test mode every handler is wrapped so that firing is visible in its
    // own right, separately from whatever the handler then decides to do.
    const instrument = (name, handler) => async (event) => {
      const timestamp = new Date().toISOString();
      const payload = event?.detail ?? null;
      console.log('[SingleSession][unregister-test] handler fired', {
        component: name,
        timestamp,
        payload,
      });
      addLog(`🔔 handler FIRED on "${name}" @ ${timestamp} — payload: ${safeJson(payload)}`);
      return handler(event);
    };

    const register = (id, el, handler) => {
      const wrapped = testMode === 'unregister' ? instrument(id, handler) : handler;
      handlerRegistry.current[id] = wrapped;
      el.registerWalletsHandler(wrapped);
      setHandlerStatus(prev => ({ ...prev, [id]: true }));
    };

    // attachedTo is the component the handler was registered on, which in
    // queryselector mode is not necessarily the one the customer used.
    const makeHandler = (attachedTo, el) => async (event) => {
      const clicked = clickedSection.current;
      const detail = event.detail || {};
      addLog(`wallet result (${detail.type || 'unknown wallet'}) → handler attached to "${attachedTo}", customer clicked "${clicked || 'unknown'}"`);
      if (clicked && clicked !== attachedTo) {
        addLog(`⚠️ MISMATCH — the payment started in "${clicked}" but is being handled as "${attachedTo}"`);
      }
      if (proceedClaimed.current) {
        addLog(`${attachedTo}: wallet result ignored — another handler already claimed it`);
        return;
      }
      proceedClaimed.current = true;
      addLog(`${attachedTo}: proceeding ${money(totalRef.current)} on session ${sessionIdRef.current}`);
      await runProceed({
        section: attachedTo,
        amount: totalRef.current,
        extra: proceedAddressFields(detail),
        el,
      });
    };

    // One handler, on whichever super-single-checkout the document hands back
    // first. No other component gets one.
    if (handlerMode === 'queryselector') {
      const interval = setInterval(() => {
        const el = document.querySelector('super-single-checkout');
        if (typeof el?.registerWalletsHandler !== 'function') return;
        clearInterval(interval);
        const attachedTo = ALL_SECTIONS.find(s => elementId(s.id) === el.id)?.id || el.id || 'unknown';
        addLog(`wallet handler registered ONCE, on document.querySelector('super-single-checkout') → "${attachedTo}"`);
        addLog(`no handler registered on: ${ALL_SECTIONS.filter(s => s.id !== attachedTo).map(s => s.id).join(', ')}`);
        register(attachedTo, el, makeHandler(attachedTo, el));
      }, 200);
      return () => clearInterval(interval);
    }

    const walletSections = ALL_SECTIONS.filter(s => !s.ownButton);
    const registered = new Set();

    const interval = setInterval(() => {
      walletSections.forEach((section) => {
        if (registered.has(section.id)) return;
        const el = document.getElementById(elementId(section.id));
        if (typeof el?.registerWalletsHandler !== 'function') return;
        registered.add(section.id);
        addLog(`${section.id}: wallet handler registered`);
        register(section.id, el, makeHandler(section.id, el));
      });
      if (registered.size === walletSections.length) clearInterval(interval);
    }, 200);

    return () => clearInterval(interval);
    // runProceed is stable for the life of the session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionToken, checkoutSessionId, handlerMode, testMode, addLog]);

  // ── Unregister test controls ──────────────────────────────────────────────
  // Only rendered under ?test=unregister. Each one acts on a single element,
  // which is exactly the thing in question.
  const unregisterOne = (id) => {
    const el = document.getElementById(elementId(id));
    if (typeof el?.unregisterWalletHandler !== 'function') {
      addLog(`${id}: unregisterWalletHandler() is not available on the component`);
      return;
    }
    el.unregisterWalletHandler();
    setHandlerStatus(prev => ({ ...prev, [id]: false }));
    addLog(`${id} handler unregistered`);
  };

  const reregisterAll = () => {
    const ids = Object.keys(handlerRegistry.current);
    if (ids.length === 0) {
      addLog('nothing to re-register — no handler has been registered yet');
      return;
    }
    ids.forEach((id) => {
      const el = document.getElementById(elementId(id));
      if (typeof el?.registerWalletsHandler !== 'function') {
        addLog(`${id}: registerWalletsHandler() is not available on the component`);
        return;
      }
      // Registering over a live registration would leave the previous window
      // listener attached with no controller left to abort it, so anything we
      // still believe is registered is cleared first.
      if (handlerStatus[id] === true && typeof el.unregisterWalletHandler === 'function') {
        el.unregisterWalletHandler();
        addLog(`${id}: cleared the existing registration first`);
      }
      el.registerWalletsHandler(handlerRegistry.current[id]);
      setHandlerStatus(prev => ({ ...prev, [id]: true }));
      addLog(`${id}: handler re-registered`);
    });
  };

  const showHandlerStatus = () => {
    addLog('— handler status (what this page believes, from the calls it made) —');
    ALL_SECTIONS.forEach((section) => {
      const state = handlerStatus[section.id];
      const label = state === true ? 'REGISTERED'
        : state === false ? 'UNREGISTERED'
        : 'never registered';
      addLog(`   ${section.id}: ${label}`);
    });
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
    clickedSection.current = section.id;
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
    clickedSection.current = section.id;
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
      currency="GBP"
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

      <div style={{
        ...sectionBox,
        borderColor: handlerMode === 'queryselector' ? '#e67e22' : SUPER.border,
        backgroundColor: handlerMode === 'queryselector' ? '#fff6ec' : '#fff',
      }}>
        <p style={{ margin: '0 0 4px', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.06em', color: SUPER.muted }}>
          Handler mode
        </p>
        <div style={{ fontWeight: 700, fontSize: '14px' }}>{HANDLER_MODES[handlerMode]}</div>
        <p style={{ margin: '6px 0 0', fontSize: '12px', color: SUPER.muted }}>
          {handlerMode === 'queryselector'
            ? 'registerWalletsHandler called once, on document.querySelector(\'super-single-checkout\') — the express component. No other component has a handler. This is the merchant\'s bug, reproduced on purpose.'
            : 'registerWalletsHandler called on each component that can produce a wallet payment. This is the correct wiring.'}
        </p>
        <p style={{ margin: '8px 0 0', fontSize: '12px' }}>
          {handlerMode === 'queryselector'
            ? <a href="?handler=per-widget" style={{ color: SUPER.purple }}>Switch to per-widget →</a>
            : <a href="?handler=queryselector" style={{ color: '#e67e22' }}>Switch to querySelector (bug repro) →</a>}
        </p>
      </div>

      {testMode === 'unregister' && (
        <div style={{ ...sectionBox, borderColor: '#2980b9', backgroundColor: '#eef6fc' }}>
          <p style={{ margin: '0 0 4px', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.06em', color: SUPER.muted }}>
            Test mode — unregisterWalletHandler scope
          </p>
          <p style={{ margin: '0 0 10px', fontSize: '12px' }}>
            Does <code>unregisterWalletHandler()</code> affect only the element it is called
            on, or every component on the page and session? Every handler below logs when it
            fires, so the log answers it.
          </p>
          <ol style={{ margin: '0 0 12px 18px', padding: 0, fontSize: '12px', lineHeight: 1.6 }}>
            <li>Click <strong>Unregister EXPRESS handler</strong>.</li>
            <li>Pay with Google Pay from the <strong>Google Pay section</strong>, not express.</li>
            <li>Read the log: did the Google Pay section&rsquo;s handler fire, and did the payment complete?</li>
            <li>Then the other way round — <strong>Re-register all</strong>, unregister the Google Pay
                section, and pay with express Google Pay.</li>
          </ol>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            {[
              { label: 'Unregister EXPRESS handler', onClick: () => unregisterOne('express') },
              { label: 'Unregister GOOGLE PAY SECTION handler', onClick: () => unregisterOne('googlepay') },
              { label: 'Re-register all handlers', onClick: reregisterAll },
              { label: 'Show handler status', onClick: showHandlerStatus },
            ].map(btn => (
              <button
                key={btn.label}
                onClick={btn.onClick}
                style={{
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid #2980b9',
                  backgroundColor: '#fff',
                  color: '#2980b9',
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
      <div style={sectionBox} onPointerDownCapture={() => { clickedSection.current = EXPRESS.id; }}>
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
        <div key={section.id} style={sectionBox} onPointerDownCapture={() => { clickedSection.current = section.id; }}>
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
