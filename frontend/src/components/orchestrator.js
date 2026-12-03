import React, { useState } from 'react';
import { Link } from 'react-router-dom';

const API_BASE = process.env.REACT_APP_BACKEND_URL || '';

// Super's own brand values, taken from the SDK bundle's CSS custom properties.
const SUPER = {
  orange: '#FF7506',      // --color-superOrange-100
  orangeTint: '#FFEEE6',  // --color-superOrange-50
  ink: '#1E0032',         // --color-novaNeutral-800
  border: '#e0e0e0',
};

// The Super wordmark, drawn inline so the button needs no asset and stays
// crisp at any size. The other three buttons are deliberately plain text —
// they stand in for whatever PSPs the orchestrator also routes to.
const SuperMark = () => (
  <svg width="86" height="22" viewBox="0 0 172 44" role="img" aria-label="Super">
    <text
      x="0"
      y="33"
      fill="#ffffff"
      fontFamily="Inter, Helvetica Neue, Arial, sans-serif"
      fontSize="34"
      fontWeight="700"
      letterSpacing="-1.2"
    >
      super
    </text>
    <circle cx="150" cy="13" r="7" fill="#ffffff" />
  </svg>
);

// Collected at the checkout — the orchestrator owns this form, not Super.
const EMPTY_ADDRESS = {
  firstName: '',
  lastName: '',
  addressLine1: '',
  addressLine2: '',
  addressLine3: '',
  city: '',
  postCode: '',
  country: '',
  email: '',
  phone: '',
};

const SAMPLE_ADDRESS = {
  firstName: 'John',
  lastName: 'Smith',
  addressLine1: '123 Test Street',
  addressLine2: 'Flat 4B',
  addressLine3: 'Shoreditch',
  city: 'London',
  postCode: 'E1 6AN',
  country: 'GB',
  email: 'johnsmith@example.com',
  phone: '07462123456',
};

const PSPS = [
  { key: 'psp1', label: 'Example PSP 1' },
  { key: 'psp2', label: 'Example PSP 2' },
  { key: 'psp3', label: 'Example PSP 3' },
];

const ADDRESS_FIELDS = [
  ['firstName', 'First name'],
  ['lastName', 'Last name'],
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['addressLine1', 'Address line 1'],
  ['addressLine2', 'Address line 2'],
  ['addressLine3', 'Address line 3'],
  ['city', 'City'],
  ['postCode', 'Postcode'],
  ['country', 'Country'],
];

const card = {
  background: '#fff',
  border: `1px solid ${SUPER.border}`,
  borderRadius: '12px',
  padding: '24px',
  marginBottom: '20px',
};

const labelStyle = {
  display: 'block',
  fontSize: '12px',
  fontWeight: 600,
  color: '#666',
  marginBottom: '4px',
};

const inputStyle = {
  width: '100%',
  padding: '9px 11px',
  border: `1px solid ${SUPER.border}`,
  borderRadius: '8px',
  fontSize: '14px',
  boxSizing: 'border-box',
};

const pspButtonStyle = {
  width: '100%',
  padding: '16px',
  borderRadius: '10px',
  border: `1px solid ${SUPER.border}`,
  background: '#f7f7f7',
  color: '#8a8a8a',
  fontSize: '15px',
  fontWeight: 600,
  cursor: 'not-allowed',
  marginBottom: '12px',
};

const money = (pence, currency) => {
  const symbol = { GBP: '£', EUR: '€', USD: '$' }[currency] || '';
  return `${symbol}${(Number(pence || 0) / 100).toFixed(2)}`;
};

// Super's redirect lives under a different key depending on the response
// shape, so look in every place it is known to appear rather than assuming one.
const findRedirect = (body) => {
  if (!body || typeof body !== 'object') return null;
  return (
    body.redirectUrl ||
    body.paymentUrl ||
    body.url ||
    body.nextAction?.redirectUrl ||
    body.nextAction?.url ||
    body.actions?.[0]?.redirectUrl ||
    null
  );
};

const OrchestratorFlow = () => {
  // Supplied data — whatever Account Settings holds. The orchestrator would
  // read these from its own merchant configuration; here they come from the
  // one place that configures every other scenario in this sandbox.
  const [sdkConfig] = useState(() => {
    const saved = localStorage.getItem('sdk_config');
    return saved ? JSON.parse(saved) : { amount: 50000 };
  });
  const environment = localStorage.getItem('super_environment') || 'test';
  const apiVersion = localStorage.getItem('super_api_version') || '2026-04-01';

  const [amount, setAmount] = useState(sdkConfig.amount || 50000);
  const [currency, setCurrency] = useState('GBP');
  const [externalReference, setExternalReference] = useState('Demo Payment');
  const [successUrl, setSuccessUrl] = useState(`${window.location.origin}/success`);
  const [offSession, setOffSession] = useState(false);

  const [billing, setBilling] = useState(SAMPLE_ADDRESS);
  const [shipping, setShipping] = useState(SAMPLE_ADDRESS);
  const [shippingSame, setShippingSame] = useState(true);

  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [pspNotice, setPspNotice] = useState('');

  const setBillingField = (key, value) => {
    setBilling((prev) => {
      const next = { ...prev, [key]: value };
      if (shippingSame) setShipping(next);
      return next;
    });
  };

  const payWithSuper = async () => {
    setLoading(true);
    setError('');
    setResponse(null);
    setStatus(null);
    setPspNotice('');

    const body = {
      amount: Number(amount),
      currency,
      externalReference,
      offSession,
      successUrl,
      billingAddress: billing,
      shippingAddress: shippingSame ? billing : shipping,
    };

    try {
      const res = await fetch(`${API_BASE}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      setStatus(res.status);
      setResponse(data);
      if (!res.ok) {
        setError(data.detail || data.title || data.error || `Request failed (${res.status})`);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const redirectUrl = findRedirect(response);
  const sentPayload = response?._sentPayload || null;

  return (
    <div style={{ maxWidth: '960px', margin: '0 auto', padding: '30px 20px 60px', fontFamily: 'Inter, system-ui, sans-serif', color: SUPER.ink }}>
      <h2 style={{ marginBottom: '4px' }}>Orchestrator Flow</h2>
      <p style={{ color: '#666', marginTop: 0, fontSize: '14px' }}>
        How Super sits inside a payment orchestrator. The orchestrator owns the checkout
        page and collects the shopper's details itself — there is no Super component on
        this page. Choosing Super calls <code>POST /payments</code> server-side and sends
        the shopper to the URL that comes back.
      </p>

      <div style={{ ...card, background: SUPER.orangeTint, borderColor: SUPER.orange }}>
        <strong style={{ fontSize: '13px' }}>Supplied from Account Settings</strong>
        <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap', marginTop: '10px', fontSize: '13px' }}>
          <span>Environment: <code>{environment}</code></span>
          <span>API version: <code>{apiVersion}</code></span>
          <span>Amount: <code>{money(sdkConfig.amount || 50000, 'GBP')}</code></span>
          <Link to="/account" style={{ color: SUPER.orange, fontWeight: 600 }}>Change →</Link>
        </div>
        <div style={{ marginTop: '8px', fontSize: '12px', color: '#7a5a3a' }}>
          The API key and <code>paymentInitiatorId</code> are added by the backend and
          never reach the browser, which is how an orchestrator would hold them.
        </div>
      </div>

      {/* ── Order ─────────────────────────────────────────────────────────── */}
      <div style={card}>
        <h3 style={{ marginTop: 0 }}>Your order</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '14px' }}>
          <div>
            <label style={labelStyle}>Amount (minor units)</label>
            <input style={inputStyle} type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div>
            <label style={labelStyle}>Currency</label>
            <select style={inputStyle} value={currency} onChange={(e) => setCurrency(e.target.value)}>
              <option value="GBP">GBP</option>
              <option value="EUR">EUR</option>
              <option value="USD">USD</option>
            </select>
          </div>
          <div>
            <label style={labelStyle}>External reference</label>
            <input style={inputStyle} value={externalReference} onChange={(e) => setExternalReference(e.target.value)} />
          </div>
          <div>
            <label style={labelStyle}>Success URL</label>
            <input style={inputStyle} value={successUrl} onChange={(e) => setSuccessUrl(e.target.value)} />
          </div>
        </div>
        <div style={{ marginTop: '14px', display: 'flex', alignItems: 'center', gap: '18px', flexWrap: 'wrap' }}>
          <label style={{ fontSize: '13px', display: 'flex', alignItems: 'center', gap: '7px' }}>
            <input type="checkbox" checked={offSession} onChange={(e) => setOffSession(e.target.checked)} />
            <code>offSession</code>
          </label>
          <strong style={{ marginLeft: 'auto', fontSize: '18px' }}>Total {money(amount, currency)}</strong>
        </div>
      </div>

      {/* ── Collected data ────────────────────────────────────────────────── */}
      <div style={card}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0 }}>Billing details</h3>
          <span style={{ fontSize: '12px', color: '#666' }}>collected by the orchestrator</span>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: '8px' }}>
            <button
              onClick={() => { setBilling(SAMPLE_ADDRESS); if (shippingSame) setShipping(SAMPLE_ADDRESS); }}
              style={{ ...pspButtonStyle, width: 'auto', padding: '6px 12px', margin: 0, cursor: 'pointer', color: SUPER.ink, fontSize: '12px' }}
            >
              Fill sample
            </button>
            <button
              onClick={() => { setBilling(EMPTY_ADDRESS); if (shippingSame) setShipping(EMPTY_ADDRESS); }}
              style={{ ...pspButtonStyle, width: 'auto', padding: '6px 12px', margin: 0, cursor: 'pointer', color: SUPER.ink, fontSize: '12px' }}
            >
              Clear
            </button>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginTop: '16px' }}>
          {ADDRESS_FIELDS.map(([key, label]) => (
            <div key={key}>
              <label style={labelStyle}>{label}</label>
              <input style={inputStyle} value={billing[key]} onChange={(e) => setBillingField(key, e.target.value)} />
            </div>
          ))}
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: '7px', marginTop: '16px', fontSize: '13px' }}>
          <input
            type="checkbox"
            checked={shippingSame}
            onChange={(e) => { setShippingSame(e.target.checked); if (e.target.checked) setShipping(billing); }}
          />
          Ship to the billing address
        </label>
        {!shippingSame && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginTop: '16px' }}>
            {ADDRESS_FIELDS.map(([key, label]) => (
              <div key={key}>
                <label style={labelStyle}>Shipping {label.toLowerCase()}</label>
                <input
                  style={inputStyle}
                  value={shipping[key]}
                  onChange={(e) => setShipping((prev) => ({ ...prev, [key]: e.target.value }))}
                />
              </div>
            ))}
          </div>
        )}
        <div style={{ marginTop: '12px', fontSize: '12px', color: '#666' }}>
          Blank fields are dropped before the request rather than sent as empty strings.
        </div>
      </div>

      {/* ── Payment methods ───────────────────────────────────────────────── */}
      <div style={card}>
        <h3 style={{ marginTop: 0 }}>How would you like to pay?</h3>
        <button
          onClick={payWithSuper}
          disabled={loading}
          style={{
            width: '100%',
            padding: '16px',
            borderRadius: '10px',
            border: 'none',
            background: SUPER.orange,
            color: '#fff',
            fontSize: '15px',
            fontWeight: 700,
            cursor: loading ? 'wait' : 'pointer',
            marginBottom: '12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '10px',
            opacity: loading ? 0.7 : 1,
          }}
        >
          {loading ? 'Creating payment…' : <>Pay with <SuperMark /></>}
        </button>

        {PSPS.map((psp) => (
          <button
            key={psp.key}
            style={pspButtonStyle}
            onClick={() => setPspNotice(`${psp.label} is a placeholder — only the Super button is wired up in this demo.`)}
          >
            {psp.label}
          </button>
        ))}

        {pspNotice && (
          <div style={{ fontSize: '13px', color: '#666', marginTop: '4px' }}>{pspNotice}</div>
        )}
      </div>

      {/* ── Result ────────────────────────────────────────────────────────── */}
      {error && (
        <div style={{ ...card, borderColor: '#d64545', background: '#fdf0f0', color: '#8d2b2b' }}>
          <strong>Request failed{status ? ` (${status})` : ''}</strong>
          <div style={{ marginTop: '6px', fontSize: '14px' }}>{error}</div>
        </div>
      )}

      {redirectUrl && (
        <div style={{ ...card, borderColor: SUPER.orange, background: SUPER.orangeTint }}>
          <strong>Payment created</strong>
          <div style={{ fontSize: '13px', marginTop: '6px' }}>
            Super returned a redirect URL. An orchestrator sends the shopper straight there.
          </div>
          <a
            href={redirectUrl}
            style={{
              display: 'inline-block', marginTop: '12px', padding: '12px 20px',
              background: SUPER.orange, color: '#fff', borderRadius: '10px',
              textDecoration: 'none', fontWeight: 700,
            }}
          >
            Continue to Super →
          </a>
          <div style={{ fontSize: '11px', color: '#7a5a3a', marginTop: '10px', wordBreak: 'break-all' }}>{redirectUrl}</div>
        </div>
      )}

      {sentPayload && (
        <div style={card}>
          <h3 style={{ marginTop: 0 }}>Request sent to <code>POST /payments</code></h3>
          <pre style={{ background: '#1e1e1e', color: '#d4d4d4', padding: '16px', borderRadius: '8px', overflowX: 'auto', fontSize: '12px' }}>
            {JSON.stringify(sentPayload, null, 2)}
          </pre>
        </div>
      )}

      {response && (
        <div style={card}>
          <h3 style={{ marginTop: 0 }}>Response {status ? `(${status})` : ''}</h3>
          <pre style={{ background: '#1e1e1e', color: '#d4d4d4', padding: '16px', borderRadius: '8px', overflowX: 'auto', fontSize: '12px' }}>
            {JSON.stringify((({ _sentPayload, ...rest }) => rest)(response), null, 2)}
          </pre>
          <div style={{ fontSize: '12px', color: '#666' }}>
            The full exchange is also in the <Link to="/logs">Request Log</Link>.
          </div>
        </div>
      )}
    </div>
  );
};

export default OrchestratorFlow;
