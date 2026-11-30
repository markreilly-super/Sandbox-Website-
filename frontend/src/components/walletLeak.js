import React, { useState, useEffect, useRef } from 'react';
import { proceedAddressFields } from '../walletAddress';

const API_BASE = process.env.REACT_APP_BACKEND_URL || '';

const SUPER = {
  orange: '#FF7506',
  orangeTint: '#FFEEE6',
  ink: '#1E0032',
  border: '#e0e0e0',
};

// The three buttons a merchant splits their payment methods across. Each is a
// separate payment-to-display on its own <super-single-checkout>.
const METHODS = [
  { key: 'CARD', label: 'Card', wallet: false },
  { key: 'APPLE_PAY', label: 'Apple Pay', wallet: true },
  { key: 'GOOGLE_PAY', label: 'Google Pay', wallet: true },
];

// Reproduces a merchant who mints a new checkout session every time the shopper
// switches payment method, and registers a wallets handler on every mount
// without ever unregistering.
//
// registerWalletsHandler puts its listener on window and replaces its
// AbortController without aborting the previous one, so each mount leaves
// another listener behind that nothing can remove. The confirmation is
// dispatched as a plain window event carrying no session or component identity,
// so one wallet tap fires every listener that has ever been registered — each
// proceeding the session it closed over at registration.
const WalletLeak = () => {
  const [method, setMethod] = useState(null);
  const [session, setSession] = useState(null);      // { id, token } for the live mount
  const [sessions, setSessions] = useState([]);      // every session minted this page view
  const [sdkReady, setSdkReady] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const [log, setLog] = useState([]);
  const [fires, setFires] = useState([]);            // one row per handler that fired

  const [sdkConfig] = useState(() => {
    const saved = localStorage.getItem('sdk_config');
    return saved ? JSON.parse(saved) : {};
  });
  const amount = sdkConfig.amount || 15000;

  const registeredRef = useRef(false);
  const seqRef = useRef(0);
  const tapRef = useRef(0);
  // Current session id, readable from inside a handler that closed over an old one.
  const sessionRef = useRef(null);
  // Mirrored into state so the counters below re-render.
  const [registeredCount, setRegisteredCount] = useState(0);

  const addLog = (text, tone = 'plain') =>
    setLog(prev => [...prev, { t: new Date().toLocaleTimeString(), text, tone }]);

  // ── Switching method mints a brand new session, exactly as the client does ──
  const chooseMethod = async (key) => {
    setMethod(key);
    setSdkReady(false);
    setSessionError('');
    try {
      const res = await fetch(`${API_BASE}/checkout-sessions`, { method: 'POST' });
      const data = await res.json();
      if (!data.checkoutSessionToken) {
        setSessionError(data.detail || data.error || 'Failed to create session');
        return;
      }
      const next = { id: data.checkoutSessionId, token: data.checkoutSessionToken };
      setSession(next);
      setSessions(prev => [...prev, { ...next, method: key, n: prev.length + 1 }]);
      addLog(`Selected ${key} — new session ${data.checkoutSessionId.slice(0, 8)}…`, 'session');
    } catch (err) {
      setSessionError(err.message);
    }
  };

  // ── Register a wallets handler on every mount, never unregister ────────────
  useEffect(() => {
    if (!session?.token || !METHODS.find(m => m.key === method)?.wallet) return;
    registeredRef.current = false;

    const interval = setInterval(() => {
      const el = document.getElementById('leak-single-checkout');
      if (!el || typeof el.registerWalletsHandler !== 'function') return;
      if (registeredRef.current) return;
      registeredRef.current = true;
      clearInterval(interval);
      setSdkReady(true);

      const handlerId = ++seqRef.current;
      setRegisteredCount(handlerId);
      // Captured at registration, as a merchant handler would. This is what
      // makes an orphan proceed a stale session rather than the live one.
      const mySessionId = session.id;
      const myMethod = method;

      el.registerWalletsHandler(async (event) => {
        const tap = tapRef.current;
        const stale = mySessionId !== sessionRef.current;
        setFires(prev => [...prev, {
          tap, handlerId, sessionId: mySessionId, method: myMethod, stale, status: 'calling…',
        }]);
        addLog(
          `⚡ handler #${handlerId} fired → proceeding session ${mySessionId.slice(0, 8)}…` +
          (stale ? '  ← STALE, not the session on screen' : '  (live session)'),
          stale ? 'stale' : 'live',
        );

        try {
          const res = await fetch(`${API_BASE}/checkout-sessions/${mySessionId}/proceed`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amount,
              email: 'customer@example.com',
              phone: '07700900000',
              externalReference: `LEAK_ORDER_${handlerId}_${Date.now()}`,
              ...proceedAddressFields(event?.detail),
            }),
          });
          const data = await res.json();
          const outcome = data.redirectUrl
            ? `HTTP ${res.status} → redirectUrl`
            : `HTTP ${res.status} ${data.detail || data.error || 'no redirectUrl'}`;
          setFires(prev => prev.map(f =>
            f.tap === tap && f.handlerId === handlerId ? { ...f, status: outcome } : f));
          addLog(`   handler #${handlerId} proceed: ${outcome}`, stale ? 'stale' : 'live');
          // Deliberately not following redirectUrl. Navigating away would end the
          // page view and hide the other handlers' results, which are the point.
        } catch (err) {
          setFires(prev => prev.map(f =>
            f.tap === tap && f.handlerId === handlerId ? { ...f, status: `error: ${err.message}` } : f));
        }
      });

      addLog(
        `✅ handler #${handlerId} registered on session ${mySessionId.slice(0, 8)}…` +
        ` — ${handlerId} listener${handlerId === 1 ? '' : 's'} now on window`,
        'register',
      );
    }, 300);

    // No unregister, mirroring the client. Even calling it here would only abort
    // the controller belonging to whichever element is resolved at teardown.
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, method]);

  useEffect(() => { sessionRef.current = session?.id || null; }, [session]);

  // Each tap groups the handlers that fired together.
  useEffect(() => {
    const onConfirm = () => { tapRef.current += 1; };
    window.addEventListener('superpayments:expressCheckoutConfirmed', onConfirm, { capture: true });
    return () => window.removeEventListener('superpayments:expressCheckoutConfirmed', onConfirm, { capture: true });
  }, []);

  const reset = () => {
    setMethod(null); setSession(null); setSessions([]);
    setLog([]); setFires([]); setSdkReady(false);
    seqRef.current = 0; tapRef.current = 0; registeredRef.current = false;
    setRegisteredCount(0);
    addLog('Reset — reload the page to clear the leaked window listeners too', 'plain');
  };

  const tapGroups = [...new Set(fires.map(f => f.tap))];

  const card = {
    border: `1px solid ${SUPER.border}`, borderRadius: '12px',
    padding: '20px', backgroundColor: '#fff', marginBottom: '20px',
  };
  const toneColour = { stale: '#c62828', live: '#2e7d32', register: '#1565c0', session: '#6a1b9a', plain: '#555' };

  return (
    <div style={{ maxWidth: '860px', margin: '0 auto', padding: '30px 20px', fontFamily: 'system-ui, sans-serif', color: SUPER.ink }}>
      <h1 style={{ fontSize: '24px', marginBottom: '6px' }}>Wallet handler leak — multi-session</h1>
      <p style={{ fontSize: '14px', color: '#555', marginTop: 0, lineHeight: 1.6 }}>
        Each payment method is its own <code>&lt;super-single-checkout&gt;</code>, and switching
        method mints a new checkout session — the client's structure. A wallets handler is
        registered on every mount and never unregistered.
      </p>
      <p style={{ fontSize: '14px', color: '#555', lineHeight: 1.6 }}>
        <strong>To reproduce:</strong> choose Google Pay, then Card, then Google Pay again, then
        tap the wallet button once. Every handler registered so far will fire, each proceeding
        the session it was registered with.
      </p>

      <div style={card}>
        <div style={{ display: 'flex', gap: '10px', marginBottom: '16px', flexWrap: 'wrap' }}>
          {METHODS.map(m => (
            <button
              key={m.key}
              onClick={() => chooseMethod(m.key)}
              style={{
                padding: '12px 18px', borderRadius: '8px', cursor: 'pointer', fontSize: '14px',
                fontWeight: 600,
                border: `1px solid ${method === m.key ? SUPER.orange : SUPER.border}`,
                backgroundColor: method === m.key ? SUPER.orangeTint : '#fff',
                color: SUPER.ink,
              }}
            >
              {m.label}
            </button>
          ))}
          <button
            onClick={reset}
            style={{
              padding: '12px 18px', borderRadius: '8px', cursor: 'pointer', fontSize: '14px',
              border: `1px solid ${SUPER.border}`, backgroundColor: '#fafafa', color: '#666',
              marginLeft: 'auto',
            }}
          >
            Reset view
          </button>
        </div>

        <div style={{ fontSize: '12px', color: '#666', marginBottom: '14px' }}>
          Sessions minted: <strong>{sessions.length}</strong>
          {'  ·  '}Handlers registered: <strong>{registeredCount}</strong>
          {registeredCount > 1 && (
            <span style={{ color: '#c62828', fontWeight: 600 }}>
              {'  ·  '}{registeredCount - 1} orphaned on window
            </span>
          )}
        </div>

        {sessionError && (
          <div style={{ padding: '10px', borderRadius: '6px', backgroundColor: '#ffebee', color: '#c62828', fontSize: '13px', marginBottom: '12px' }}>
            {sessionError}
          </div>
        )}

        {session?.token ? (
          <super-single-checkout
            key={session.token}
            id="leak-single-checkout"
            ref={el => { if (el) { el.paymentToDisplay = method; } }}
            amount={String(amount)}
            checkout-session-token={session.token}
            currency="GBP"
            {...(sdkConfig.hidePostCode ? { 'hide-post-code': 'true' } : {})}
          />
        ) : (
          <div style={{ color: '#999', fontSize: '14px', padding: '30px 0', textAlign: 'center' }}>
            Pick a payment method to create a session.
          </div>
        )}
        {session?.token && !sdkReady && METHODS.find(m => m.key === method)?.wallet && (
          <div style={{ fontSize: '12px', color: '#999', marginTop: '10px' }}>Waiting for the SDK to expose registerWalletsHandler…</div>
        )}
      </div>

      {tapGroups.length > 0 && (
        <div style={card}>
          <h2 style={{ fontSize: '16px', marginTop: 0 }}>Proceeds per wallet tap</h2>
          {tapGroups.map(tap => {
            const rows = fires.filter(f => f.tap === tap);
            return (
              <div key={tap} style={{ marginBottom: '16px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '6px' }}>
                  Tap {tap + 1} — {rows.length} /proceed call{rows.length === 1 ? '' : 's'}
                  {rows.length > 1 && <span style={{ color: '#c62828' }}> on {new Set(rows.map(r => r.sessionId)).size} different sessions</span>}
                </div>
                {rows.map((r, i) => (
                  <div key={i} style={{
                    fontSize: '12px', fontFamily: 'ui-monospace, monospace', padding: '7px 10px',
                    borderRadius: '6px', marginBottom: '4px',
                    backgroundColor: r.stale ? '#ffebee' : '#e8f5e9',
                    color: r.stale ? '#c62828' : '#2e7d32',
                  }}>
                    handler #{r.handlerId} · {r.method} · session {r.sessionId.slice(0, 8)}…
                    {r.stale ? ' · STALE' : ' · live'} · {r.status}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {sessions.length > 0 && (
        <div style={card}>
          <h2 style={{ fontSize: '16px', marginTop: 0 }}>Sessions minted this page view</h2>
          {sessions.map(s => (
            <div key={s.id} style={{ fontSize: '12px', fontFamily: 'ui-monospace, monospace', color: '#555', padding: '3px 0' }}>
              {s.n}. {s.method} — {s.id}
              {s.id === session?.id && <span style={{ color: SUPER.orange, fontWeight: 700 }}> ← on screen</span>}
            </div>
          ))}
        </div>
      )}

      <div style={card}>
        <h2 style={{ fontSize: '16px', marginTop: 0 }}>Log</h2>
        {log.length === 0 ? (
          <div style={{ fontSize: '13px', color: '#999' }}>Nothing yet.</div>
        ) : log.map((l, i) => (
          <div key={i} style={{ fontSize: '12px', fontFamily: 'ui-monospace, monospace', color: toneColour[l.tone], padding: '2px 0' }}>
            {l.t}  {l.text}
          </div>
        ))}
      </div>

      <div style={{ ...card, backgroundColor: '#fff8e1', borderColor: '#ffc107' }}>
        <h2 style={{ fontSize: '15px', marginTop: 0 }}>What this shows</h2>
        <p style={{ fontSize: '13px', lineHeight: 1.6, margin: '0 0 10px' }}>
          The SDK dispatches <code>superpayments:expressCheckoutConfirmed</code> on{' '}
          <code>window</code> with a detail of <code>{'{ type, billingAddress, shippingAddress, email }'}</code>.
          Nothing in it identifies which component was tapped, so a handler cannot tell whether
          the event was meant for it.
        </p>
        <p style={{ fontSize: '13px', lineHeight: 1.6, margin: '0 0 10px' }}>
          <code>registerWalletsHandler</code> assigns a fresh <code>AbortController</code> over the
          previous one without aborting it, so the earlier listener stays on <code>window</code>{' '}
          with no handle left to remove it. Registering twice leaks permanently for that page view.
        </p>
        <p style={{ fontSize: '13px', lineHeight: 1.6, margin: 0 }}>
          Aborting before replacing would make this harmless no matter how the merchant's teardown
          is written.
        </p>
      </div>
    </div>
  );
};

export default WalletLeak;
