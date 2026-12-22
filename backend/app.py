import os
import hmac
import hashlib
import base64
import time
import requests
import uuid
import json
import stripe
import threading
import queue
from collections import deque
from datetime import datetime
from flask import Flask, jsonify, request, Response, send_from_directory, has_request_context
from flask_cors import CORS

# Load .env file if present (keeps secrets out of source control)
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass  # python-dotenv not installed — set env vars manually

# Path to the React production build (relative to this file)
STATIC_FOLDER = os.path.join(os.path.dirname(__file__), '..', 'frontend', 'build')

app = Flask(__name__, static_folder=STATIC_FOLDER, static_url_path='')

# CORS for local development; in production the React build is served by Flask directly
CORS(app)

# Base URL of the frontend — used for redirect URLs sent to the Super Payments API
FRONTEND_URL = os.environ.get('FRONTEND_URL', 'http://localhost:3000')

# Configuration - environment credentials
CREDENTIALS = {
    'test': {
        'api_key': "sk_test_n8Wy6QkSyLpANd-CdDZsIiBubwpJsvOlaG5LWCVD",
        'initiator_id': "e31e45fe-76c9-4ba2-ad41-c206481f3398",
        'brand_id': "0714ece1-629a-47ef-a01a-c79ae8dc2bab",
        'base_url': "https://api.test.superpayments.com",
        'webhook_secret': os.environ.get('SUPER_WEBHOOK_SECRET', ''),
    },
    'staging': {
        'api_key': "sk_stag_XrVGCPkQVU2c7ARBZ871bWe4LrWNEq7IvLgcu15X",
        'initiator_id': "e5e91d66-6068-4be4-a215-553234cff36b",
        'brand_id': "7d1951a7-29ae-4156-b10f-2fae0105b7f0",
        'base_url': "https://api.staging.superpayments.com",
        'webhook_secret': os.environ.get('SUPER_STAG_WEBHOOK_SECRET', ''),
    },
    'production': {
        'api_key': os.environ.get('SUPER_PROD_API_KEY', ''),
        'initiator_id': os.environ.get('SUPER_PROD_INITIATOR_ID', ''),
        'brand_id': os.environ.get('SUPER_PROD_BRAND_ID', ''),
        'base_url': "https://api.superpayments.com",
        'webhook_secret': os.environ.get('SUPER_PROD_WEBHOOK_SECRET', ''),
    },
    'custom': {
        'api_key': '',
        'initiator_id': '',
        'brand_id': '',
        'base_url': '',
        'webhook_secret': '',
    }
}

current_env = 'test'
current_api_version = '2026-04-01'

API_VERSIONS = ['2026-04-01', '2026-08-01']

# The customer list is read to pick a customer, not to reproduce a client's
# version-specific behaviour. 2026-04-01 omits the whole `card` object from
# each payment method (brand, last4 and walletType all absent), so pin the
# listing to 2026-08-01 and keep wallet detection working regardless of the
# version selected for the payment flows.
CUSTOMER_LIST_API_VERSION = '2026-08-01'

# ── Stripe config ─────────────────────────────────────────────────────────────
# Set STRIPE_SECRET_KEY in backend/.env (gitignored) or your shell environment
STRIPE_SECRET_KEY = os.environ.get('STRIPE_SECRET_KEY', '')
stripe.api_key = STRIPE_SECRET_KEY

def resolve_api_version():
    """The version for this request.

    Prefer the X-Api-Version header the frontend sends on every call. The
    module-level global is only a fallback: this process restarts whenever the
    free Render instance spins down, which silently reset the version to the
    default while the browser still showed the chosen one.
    """
    try:
        if has_request_context():
            header = request.headers.get('X-Api-Version')
            if header in API_VERSIONS:
                return header
    except Exception:
        pass
    return current_api_version


SUPPORTED_CURRENCIES = ("GBP", "EUR", "USD")
DEFAULT_CURRENCY = "GBP"


def resolve_currency(frontend_data=None):
    """The currency for this request.

    Account Settings is the single place it is set, so it arrives on the
    X-Currency header the frontend stamps on every backend call — the same
    pattern as X-Api-Version and X-Shopper-*. A request body field still wins,
    so a page can override for one call.
    """
    if frontend_data:
        body = (frontend_data.get("currency") or "").upper()
        if body in SUPPORTED_CURRENCIES:
            return body
    try:
        if has_request_context():
            header = (request.headers.get("X-Currency") or "").upper()
            if header in SUPPORTED_CURRENCIES:
                return header
    except Exception:
        pass
    return DEFAULT_CURRENCY


DEFAULT_SHOPPER_PHONE = "+4407462753524"
DEFAULT_SHOPPER_EMAIL = "shopper@example.com"


def resolve_shopper(frontend_data):
    """
    Build the 2026-08-01 shopper object.

    Account Settings is the single place these values are set, so they arrive on
    the X-Shopper-* headers that the frontend stamps on every backend call —
    the same pattern as X-Api-Version, and for the same reason: a page should
    not have to pass them through its own request body to get them sent.

    A request body field still wins, so a page (or the Client Mock) can override
    for one call. Sending the header as an empty string is a deliberate clear:
    it suppresses that field rather than falling back to the default, and
    clearing both omits the shopper object entirely, which is how you test what
    the component does without one.

    The phone must be a real GB or US number in E.164 format — the API
    validates it, and Ofcom's reserved 07700 900xxx test range is rejected.
    """
    def pick(body_key, header_name, default):
        if body_key in frontend_data:
            return frontend_data.get(body_key) or None
        try:
            if has_request_context():
                header = request.headers.get(header_name)
                if header is not None:
                    return header.strip() or None
        except Exception:
            pass
        return default

    shopper = {}
    phone = pick("shopperPhone", "X-Shopper-Phone", DEFAULT_SHOPPER_PHONE)
    email = pick("shopperEmail", "X-Shopper-Email", DEFAULT_SHOPPER_EMAIL)
    if phone:
        shopper["phone"] = phone
    if email:
        shopper["email"] = email
    return shopper


def get_config():
    cfg = dict(CREDENTIALS[current_env])
    cfg['api_version'] = resolve_api_version()
    if cfg.get('base_url'):
        cfg['base_url'] = f"{cfg['base_url']}/{cfg['api_version']}"
    return cfg

# ── Webhook signature verification ────────────────────────────────────────────
# The webhook secret is the Signing Key found in the Super Portal:
# Portal → Webhooks → click on the webhook → under "Signing Keys"
# Set it as SUPER_WEBHOOK_SECRET in backend/.env or your hosting env vars.
WEBHOOK_SECRET = os.environ.get('SUPER_WEBHOOK_SECRET', '')

def verify_super_signature(raw_body, header, secret):
    """
    Verifies the super-signature header using HMAC-SHA256.
    Header format: "t:<timestamp_ms>,v1:<base64_signature>"
    Returns (True, None) on success, (False, reason_string) on failure.
    """
    if not secret:
        # No secret configured — skip verification (sandbox mode)
        print('[Webhook] WARNING: SUPER_WEBHOOK_SECRET not set, skipping signature verification')
        return True, None

    if not header:
        return False, 'Missing super-signature header'

    try:
        parts = dict(p.split(':', 1) for p in header.split(','))
        timestamp = parts.get('t')
        signature = parts.get('v1')
    except Exception:
        return False, 'Malformed super-signature header'

    if not timestamp or not signature:
        return False, 'Missing t or v1 in super-signature header'

    # Replay attack protection — reject if older than 5 minutes
    age_ms = abs(time.time() * 1000 - int(timestamp))
    if age_ms > 5 * 60 * 1000:
        return False, f'Timestamp too old ({int(age_ms / 1000)}s)'

    # Build signed message: timestamp + raw body (no separator)
    message = timestamp.encode() + raw_body
    expected = base64.b64encode(
        hmac.new(secret.encode(), message, hashlib.sha256).digest()
    ).decode()

    # Constant-time comparison to prevent timing attacks
    if not hmac.compare_digest(expected, signature):
        return False, 'Signature mismatch'

    return True, None

@app.route('/ping', methods=['GET'])
def ping():
    return jsonify({'status': 'ok'})

# ── Request logging ───────────────────────────────────────────────────────────
log_history = deque(maxlen=100)
log_lock = threading.Lock()
sse_clients = set()
sse_lock = threading.Lock()

# ── Webhook logging ───────────────────────────────────────────────────────────
webhook_history = deque(maxlen=100)
webhook_lock = threading.Lock()
webhook_sse_clients = set()
webhook_sse_lock = threading.Lock()

def _add_webhook(entry):
    with webhook_lock:
        webhook_history.append(entry)
    with webhook_sse_lock:
        dead = set()
        for q in webhook_sse_clients:
            try:
                q.put_nowait(entry)
            except Exception:
                dead.add(q)
        webhook_sse_clients.difference_update(dead)

def _add_log(entry):
    with log_lock:
        log_history.append(entry)
    with sse_lock:
        dead = set()
        for q in sse_clients:
            try:
                q.put_nowait(entry)
            except Exception:
                dead.add(q)
        sse_clients.difference_update(dead)

def api_request(method, url, headers, json_body=None):
    """Make a request to Super Payments API, log it, and return the response."""
    cfg = get_config()
    path = url[len(cfg['base_url']):] or '/'
    # The version lives in base_url, so stripping it hid which version a call
    # actually used. Keep it on the logged endpoint.
    api_version = cfg.get('api_version', current_api_version)
    versioned_path = f"/{api_version}{path}"

    entry = {
        'id': str(uuid.uuid4()),
        'timestamp': datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.') + f"{datetime.utcnow().microsecond // 1000:03d}Z",
        'method': method.upper(),
        'endpoint': versioned_path,
        'api_version': api_version,
        'request_body': json_body,
        'status': None,
        'response_body': None,
    }
    try:
        resp = requests.request(method.upper(), url, headers=headers, json=json_body)
        entry['status'] = resp.status_code
        try:
            entry['response_body'] = resp.json()
        except Exception:
            entry['response_body'] = resp.text
    except Exception as e:
        entry['status'] = 0
        entry['response_body'] = str(e)
        _add_log(entry)
        raise
    _add_log(entry)
    return resp

# Apple Pay domain verification file — must be served as text/plain, never as a download
@app.route('/.well-known/apple-developer-merchantid-domain-association')
def apple_pay_domain_association():
    well_known_dir = os.path.join(os.path.dirname(__file__), '..', 'frontend', 'build', '.well-known')
    if not os.path.isdir(well_known_dir):
        # Fall back to the public/ source folder when the build doesn't exist (local dev)
        well_known_dir = os.path.join(os.path.dirname(__file__), '..', 'frontend', 'public', '.well-known')
    return send_from_directory(well_known_dir, 'apple-developer-merchantid-domain-association', mimetype='text/plain')

# Webhook endpoint to receive payment status updates from Super Payments
@app.route('/payment', methods=['POST'])
def webhooks():
    raw_body = request.get_data()
    sig_header = request.headers.get('super-signature', '')
    valid, reason = verify_super_signature(raw_body, sig_header, get_config().get("webhook_secret", ""))
    if not valid:
        print(f'[Webhook] Rejected /payment — {reason}')
        return jsonify({'error': reason}), 401

    payload = json.loads(raw_body)
    print('[Webhook received]', json.dumps(payload, indent=2))
    _add_webhook({
        'id': str(uuid.uuid4()),
        'timestamp': datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.') + f"{datetime.utcnow().microsecond // 1000:03d}Z",
        'type': 'payment',
        'endpoint': '/payment',
        'payload': payload,
        'signature_verified': True,
    })
    return 'ok', 200

@app.route('/set-api-version', methods=['POST', 'GET'])
def set_api_version():
    global current_api_version
    if request.method == 'GET':
        return jsonify({'apiVersion': current_api_version, 'availableVersions': API_VERSIONS})
    data = request.get_json() or {}
    version = data.get('apiVersion')
    if version in API_VERSIONS:
        current_api_version = version
        print(f"[API Version] Switched to: {current_api_version}")
        return jsonify({'apiVersion': current_api_version})
    return jsonify({'error': f'Invalid version. Choose from {API_VERSIONS}'}), 400

@app.route('/set-environment', methods=['POST', 'GET'])
def set_environment():
    global current_env
    if request.method == 'GET':
        return jsonify({'environment': current_env})
    data = request.get_json() or {}
    env = data.get('environment', 'test')
    if env in CREDENTIALS:
        current_env = env
        print(f"[Environment] Switched to: {current_env}")
        return jsonify({'environment': current_env})
    return jsonify({'error': 'Invalid environment. Use "test", "staging", or "custom".'}), 400

@app.route('/custom-credentials', methods=['POST'])
def set_custom_credentials():
    """Store custom API credentials and switch to the custom environment."""
    global current_env
    data = request.get_json() or {}
    env_type = data.get('envType', 'test')  # which base URL to use
    base_url = (
        "https://api.test.superpayments.com" if env_type == 'test'
        else "https://api.staging.superpayments.com"
    )
    CREDENTIALS['custom'] = {
        'api_key':      data.get('api_key', ''),
        'initiator_id': data.get('initiator_id', ''),
        'brand_id':     data.get('brand_id', ''),
        'base_url':     base_url
    }
    current_env = 'custom'
    print(f"[Custom Credentials] Applied — base_url: {base_url}")
    return jsonify({'success': True, 'environment': 'custom'})

@app.route('/custom-credentials', methods=['DELETE'])
def clear_custom_credentials():
    """Clear custom credentials and revert to test environment."""
    global current_env
    CREDENTIALS['custom'] = {'api_key': '', 'initiator_id': '', 'brand_id': '', 'base_url': ''}
    if current_env == 'custom':
        current_env = 'test'
    print(f"[Custom Credentials] Cleared — reverted to: {current_env}")
    return jsonify({'cleared': True, 'environment': current_env})

@app.route('/logs', methods=['GET'])
def get_logs():
    with log_lock:
        return jsonify(list(log_history))

@app.route('/logs', methods=['DELETE'])
def clear_logs():
    with log_lock:
        log_history.clear()
    return jsonify({'cleared': True})

@app.route('/logs/stream')
def logs_stream():
    def generate():
        client_q = queue.Queue()
        with sse_lock:
            sse_clients.add(client_q)
        try:
            yield ': connected\n\n'
            while True:
                try:
                    entry = client_q.get(timeout=15)
                    yield f'data: {json.dumps(entry)}\n\n'
                except queue.Empty:
                    yield ': keepalive\n\n'
        except GeneratorExit:
            pass
        finally:
            with sse_lock:
                sse_clients.discard(client_q)
    return Response(generate(), content_type='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})

@app.route('/refund', methods=['POST'])
def refundWebhooks():
    raw_body = request.get_data()
    sig_header = request.headers.get('super-signature', '')
    valid, reason = verify_super_signature(raw_body, sig_header, get_config().get("webhook_secret", ""))
    if not valid:
        print(f'[Webhook] Rejected /refund — {reason}')
        return jsonify({'error': reason}), 401

    payload = json.loads(raw_body)
    print('[Refund Webhook received]', json.dumps(payload, indent=2))
    _add_webhook({
        'id': str(uuid.uuid4()),
        'timestamp': datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.') + f"{datetime.utcnow().microsecond // 1000:03d}Z",
        'type': 'refund',
        'endpoint': '/refund',
        'payload': payload,
        'signature_verified': True,
    })
    return 'ok', 200

@app.route('/webhooks', methods=['GET'])
def get_webhooks():
    with webhook_lock:
        return jsonify(list(webhook_history))

@app.route('/webhooks', methods=['DELETE'])
def clear_webhooks():
    with webhook_lock:
        webhook_history.clear()
    return jsonify({'cleared': True})

@app.route('/webhooks/stream')
def webhooks_stream():
    def generate():
        client_q = queue.Queue()
        with webhook_sse_lock:
            webhook_sse_clients.add(client_q)
        try:
            yield ': connected\n\n'
            while True:
                try:
                    entry = client_q.get(timeout=15)
                    yield f'data: {json.dumps(entry)}\n\n'
                except queue.Empty:
                    yield ': keepalive\n\n'
        except GeneratorExit:
            pass
        finally:
            with webhook_sse_lock:
                webhook_sse_clients.discard(client_q)
    return Response(generate(), content_type='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})

@app.route('/checkout-sessions', methods=['POST'])
def create_checkout():
    """
    Step 1: Create a Checkout Session.
    Optionally accepts { customerId } in the request body to link a saved-card customer.
    """
    cfg = get_config()
    headers = {
        'Authorization': cfg['api_key'],
        'Content-Type': 'application/json'
    }
    frontend_data = request.get_json(silent=True) or {}

    # currency is REQUIRED here — tested 22 Dec 2026 by removing it, and the
    # session is not created at all without it. It resolves the same way as on
    # /proceed (Account Settings via the X-Currency header), so the session and
    # the payment that follows it cannot disagree. A page can still override
    # per request by sending `currency` in the body.
    payload = {
        "paymentInitiatorId": cfg['initiator_id'],
        "currency": resolve_currency(frontend_data),
    }

    customer_id = frontend_data.get("customerId")
    payment_method_id = frontend_data.get("paymentMethodId")
    wowcher_flow = frontend_data.get("wowcherFlow", False)
    upsell_flow = frontend_data.get("upsellFlow", False)

    if customer_id:
        if upsell_flow and payment_method_id:
            # Upsell: session locked to a specific saved card.
            # Per the docs the body is only customer + paymentInitiatorId —
            # the amount belongs on the component and the proceed call.
            payload["customer"] = {
                "id": customer_id,
                "existingPaymentMethodId": payment_method_id,
            }
        elif wowcher_flow:
            # Save Card + Take Payment
            payload["customer"] = {
                "id": customer_id,
            }
        else:
            customer_obj = {"id": customer_id}
            if cfg['api_version'] == '2026-04-01':
                customer_obj["savePaymentMethod"] = True
            payload["customer"] = customer_obj

    # 2026-08-01 adds a shopper object carrying the shopper's contact details.
    # 2026-04-01 accepts and silently ignores it, so it is only sent on the
    # version that uses it. The values come from Account Settings — see
    # resolve_shopper for how they arrive and how to clear them.
    if cfg['api_version'] == '2026-08-01':
        shopper = resolve_shopper(frontend_data)
        if shopper:
            payload["shopper"] = shopper
            print(f"[checkout-sessions] shopper object: {shopper}")
        else:
            print("[checkout-sessions] shopper object: OMITTED (cleared in Account Settings)")

    # Raw session override — lets the Client Mock page send a hand-edited
    # checkout-session body verbatim, so a client's exact request shape can be
    # reproduced without a code change. paymentInitiatorId is injected only if
    # omitted, matching the proceed override.
    raw_session = frontend_data.get("rawSession")
    if isinstance(raw_session, dict):
        payload = dict(raw_session)
        payload.setdefault("paymentInitiatorId", cfg['initiator_id'])
        payload.setdefault("currency", resolve_currency(frontend_data))
        print(f"[checkout-sessions] RAW session override: {payload}")

    try:
        print(f"--- Step 1: Requesting session from {cfg['base_url']} ---")
        print(f"[checkout-sessions] Payload being sent: {payload}")
        response = api_request('POST', f"{cfg['base_url']}/checkout-sessions", headers, payload)
        response_data = response.json()
        print("Super Payments Response:", response_data)

        return jsonify(response_data), response.status_code

    except Exception as e:
        print(f"Error in Step 1: {str(e)}")
        return jsonify({"error": str(e)}), 500


# The address fields /proceed accepts. Anything else is dropped before the
# request is forwarded, because the API rejects unknown keys. Note there is no
# state / county / province field, so an express wallet's administrativeArea
# ("NSW", "CA", ...) has nowhere to go and is discarded client-side.
PROCEED_ADDRESS_FIELDS = (
    "firstName", "lastName",
    "addressLine1", "addressLine2", "addressLine3",
    "city", "country", "postCode",
    "email", "phone",
)


@app.route('/checkout-sessions/<session_id>/proceed', methods=['POST'])
def proceed_checkout(session_id):
    """
    Step 4: Proceed with Checkout
    """
    cfg = get_config()
    proceed_url = f"{cfg['base_url']}/checkout-sessions/{session_id}/proceed"

    print(f"Proceed URL: {proceed_url}")
    print(f"[Environment] Proceed {current_env}")

    headers = {
        'Authorization': cfg['api_key'],
        'Content-Type': 'application/json'
    }

    frontend_data = request.json
    upsell_flow = frontend_data.get("upsellFlow", False)
    wowcher_flow = frontend_data.get("wowcherFlow", False)

    payload = {
        "amount": frontend_data.get("amount", 5000), # Default to 5000 (e.g. £50.00) if not sent
        "cancelUrl": f"{FRONTEND_URL}/cancel",
        "failureUrl": f"{FRONTEND_URL}/failure",
        "successUrl": f"{FRONTEND_URL}/success",
        "externalReference": frontend_data.get("externalReference", "TEST_ORDER_001_VIA_LOCALHOST"),
        "paymentInitiatorId": cfg['initiator_id'],
        "currency": resolve_currency(frontend_data),
        "metadata": {
            "firstName": "Mark",
            "lastName": "Reilly"
        },
        "shippingAddress": {
            "firstName": frontend_data.get("firstName") or "Test",
            "lastName": frontend_data.get("lastName") or "User",
            "addressLine1": "123 Test Street",
            "addressLine2": "Flat 4B",
            "addressLine3": "Shoreditch",
            "city": "London",
            "country": "GB",
            "postCode": "E1 6AN",
            "email": frontend_data.get("email") or "customer@example.com",
            "phone": frontend_data.get("phone") or "07700900000"
        },
        "billingAddress": {
            "firstName": frontend_data.get("firstName") or "Test",
            "lastName": frontend_data.get("lastName") or "User",
            "addressLine1": "123 Test Street",
            "addressLine2": "Flat 4B",
            "addressLine3": "Shoreditch",
            "city": "London",
            "country": "GB",
            "postCode": "SW1A 2AA",
            "email": frontend_data.get("email") or "customer@example.com",
            "phone": frontend_data.get("phone") or "07700900000"
        },
    }

    # Express wallets return the shopper's real billing / shipping address on
    # the confirmed event. When a page forwards it, it REPLACES the hardcoded
    # test address wholesale rather than merging into it — a half-wallet,
    # half-dummy address would look genuine without being genuine, which is the
    # worst outcome when the point is to verify what the wallet actually gave us.
    for _addr_field in ("billingAddress", "shippingAddress"):
        _supplied = frontend_data.get(_addr_field)
        if isinstance(_supplied, dict):
            _filtered = {
                k: v for k, v in _supplied.items()
                if k in PROCEED_ADDRESS_FIELDS and v not in (None, "")
            }
            _dropped = sorted(set(_supplied) - set(_filtered))
            if _filtered:
                payload[_addr_field] = _filtered
                print(f"[proceed] {_addr_field} from wallet: {_filtered}")
                if _dropped:
                    print(f"[proceed] {_addr_field} dropped keys: {_dropped}")

    if wowcher_flow:
        payload["preferNativeActions"] = True
        # ON_SESSION is the one-click case (shopper present); OFF_SESSION stores
        # the card for merchant-initiated charges. Driven from the page so both
        # can be produced without a code change.
        future_usage = frontend_data.get("futureUsage")
        if future_usage not in ("ON_SESSION", "OFF_SESSION"):
            future_usage = "OFF_SESSION"
        payload["customer"] = {
            "id": frontend_data.get("customerId"),
            "savePaymentMethodOptions": {
                "futureUsage": future_usage,
            },
        }
        print(f"[proceed] savePaymentMethodOptions.futureUsage: {future_usage}")
    elif upsell_flow:
        payload["preferNativeActions"] = True
        # The upsell session is already locked to the saved card, so this is not
        # about choosing a card — it decides what this payment does to the
        # card's stored futureUsage. Sent only when the page asks for it: the
        # shopper who declines the upsell must produce a /proceed with no
        # savePaymentMethodOptions at all, which leaves the card as it was.
        future_usage = frontend_data.get("futureUsage")
        if future_usage in ("ON_SESSION", "OFF_SESSION"):
            payload["customer"] = {
                "id": frontend_data.get("customerId"),
                "savePaymentMethodOptions": {
                    "futureUsage": future_usage,
                },
            }
            print(f"[proceed][upsell] savePaymentMethodOptions.futureUsage: {future_usage}")
        else:
            print("[proceed][upsell] savePaymentMethodOptions: OMITTED")

    # Generic passthrough so any page can request inline 3DS without needing
    # its own flow flag.
    if frontend_data.get("preferNativeActions"):
        payload["preferNativeActions"] = True

    # An explicit false from the page beats the flow defaults above. Omitting
    # the key entirely (rather than sending false) reproduces a merchant who
    # never sends it at all, which is the case the docs describe.
    if "preferNativeActions" in frontend_data and not frontend_data["preferNativeActions"]:
        payload.pop("preferNativeActions", None)
        print("[proceed] preferNativeActions: OMITTED (explicit false from page)")

    # Raw payload override — lets the Token Checkout page send a hand-edited
    # proceed body verbatim. paymentInitiatorId is injected only if omitted,
    # so the request stays valid without the caller needing to know the ID.
    raw_payload = frontend_data.get("rawPayload")
    if isinstance(raw_payload, dict):
        payload = dict(raw_payload)
        payload.setdefault("paymentInitiatorId", cfg['initiator_id'])
        payload.setdefault("currency", resolve_currency(frontend_data))
        print(f"[proceed] RAW payload override: {payload}")

    try:
        print(f"--- Step 4: Proceeding for Session {session_id} ---")
        response = api_request('POST', proceed_url, headers, payload)
        response_data = response.json()
        print("Proceed API Response:", response_data)
        return jsonify(response_data), response.status_code

    except Exception as e:
        print(f"Error in Step 4: {str(e)}")
        return jsonify({"error": str(e)}), 500
    

# new endpoints for Off-Session Payments

@app.route('/customers', methods=['GET'])
def list_customers():
    """List customers with their saved payment methods (paginated)."""
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'Content-Type': 'application/json'}
    page = request.args.get('page', '1')
    try:
        # Built from the un-versioned base so the global version toggle does
        # not strip the card details this view depends on.
        base = CREDENTIALS[current_env].get('base_url') or ''
        url = f"{base}/{CUSTOMER_LIST_API_VERSION}/customers?page={page}"
        print(f"--- Listing customers: {url} ---")
        response = api_request('GET', url, headers)
        return jsonify(response.json()), response.status_code
    except Exception as e:
        print(f"Error listing customers: {str(e)}")
        return jsonify({"error": str(e)}), 500


@app.route('/customers', methods=['POST'])
def create_customer():
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'Content-Type': 'application/json'}
    frontend_data = request.get_json(silent=True) or {}
    unique_ref = str(uuid.uuid4())[:12]
    payload = {
        "externalReference": frontend_data.get("externalReference", f"Customer_{unique_ref}"),
        "brandId": cfg['brand_id'],
        "metadata": {"Name": "SandboxUser"},
    }
    for field in ("firstName", "lastName", "emailAddress", "phoneNumber"):
        if frontend_data.get(field):
            payload[field] = frontend_data[field]
    try:
        print(f"--- Creating customer via {cfg['base_url']} ---")
        print(f"[Environment] Customers: {current_env}")
        response = api_request('POST', f"{cfg['base_url']}/customers", headers, payload)
        try:
            return jsonify(response.json()), response.status_code
        except ValueError:
            # API returned an empty or non-JSON body — surface status + raw text
            return jsonify({
                "error": f"API returned HTTP {response.status_code} with non-JSON body",
                "detail": response.text or "(empty body)"
            }), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/payment-methods', methods=['POST'])
def create_payment_method():
    """Received the customerId from the frontend request body"""
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'Content-Type': 'application/json'}

    # Extract the ID sent by the frontend
    customer_id = request.json.get("customerId")

    payload = {
        "customerId": customer_id,
        "type": "CARD",
        "usage": "OFF_SESSION",
        "metadata": {"Name": "Test transaction"}
    }
    try:
        print(f"[Environment] Payment Methods: {current_env}")
        response = api_request('POST', f"{cfg['base_url']}/payment-methods", headers, payload)
        return jsonify(response.json()), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/payment-methods/<pm_id>/setup-intents', methods=['POST'])
def create_setup_intent(pm_id):
    """Step 3: Create a Setup Intent to authorize the card."""
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'Content-Type': 'application/json'}
    payload = {
        "redirectUrl": f"{FRONTEND_URL}/success"
    }
    print(f"[Environment] Setup Intents: {current_env}")
    print(f"Creating Setup Intent for Payment Method ID: {pm_id}")
    try:
        url = f"{cfg['base_url']}/payment-methods/{pm_id}/setup-intents"
        response = api_request('POST', url, headers, payload)
        print(f"Setup Intent Response: {response.status_code} - {response.text}")
        return jsonify(response.json()), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/payment-methods/<pm_id>', methods=['GET'])
def get_payment_method(pm_id):
    """Fetch payment method details including card info (last4, brand)."""
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'accept': 'application/json'}
    try:
        url = f"{cfg['base_url']}/payment-methods/{pm_id}"
        print(f"[Environment] GET Payment Method: {current_env}")
        response = api_request('GET', url, headers)
        data = response.json()
        print(f"GET Payment Method Response: {data}")
        return jsonify(data), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route('/customers/<customer_id>', methods=['GET'])
def get_customer(customer_id):
    """Fetch a customer record by ID."""
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'accept': 'application/json'}
    try:
        url = f"{cfg['base_url']}/customers/{customer_id}"
        print(f"[Environment] GET Customer: {current_env}")
        response = api_request('GET', url, headers)
        data = response.json()
        print(f"GET Customer Response: {data}")
        return jsonify(data), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route('/create-off-session-payment', methods=['POST'])
def off_session_payment():
    """Step 6: Charge the saved card when the user is NOT present."""
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'Content-Type': 'application/json'}
    frontend_data = request.json

    payload = {
        "amount": frontend_data.get("amount"),
        "currency": resolve_currency(frontend_data),
        "externalReference": "Off Session",
        "paymentMethodId": frontend_data.get("paymentMethodId"),
        "offSession": True, # CRITICAL: Tells the API to skip 3DS/User interaction
        "paymentInitiatorId": cfg['initiator_id']
    }
    try:
        print(f"[Environment] Off Session Payment: {current_env}")
        response = api_request('POST', f"{cfg['base_url']}/payments", headers, payload)
        return jsonify(response.json()), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route('/payments', methods=['POST'])
def create_payment():
    """Payment orchestrator flow — create a payment directly on /payments.

    An orchestrator does not embed Super's checkout component. It collects the
    shopper's details itself, then calls POST /payments and sends the shopper
    to the `redirectUrl` that comes back. This endpoint is that server-side
    call: the page supplies the collected addresses and the amount, and the
    paymentInitiatorId / API key are added here so they never reach the browser.
    """
    cfg = get_config()
    headers = {'Authorization': cfg['api_key'], 'Content-Type': 'application/json'}
    frontend_data = request.json or {}

    payload = {
        "amount": frontend_data.get("amount", 50000),
        "currency": resolve_currency(frontend_data),
        "externalReference": frontend_data.get("externalReference") or "Demo Payment",
        "offSession": bool(frontend_data.get("offSession", False)),
        "paymentInitiatorId": cfg['initiator_id'],
        "successUrl": frontend_data.get("successUrl") or f"{FRONTEND_URL}/success",
        "failureUrl": frontend_data.get("failureUrl") or f"{FRONTEND_URL}/failure",
        "cancelUrl": frontend_data.get("cancelUrl") or f"{FRONTEND_URL}/failure",
    }

    # Only the fields /payments accepts are forwarded, and blanks are dropped
    # rather than sent as "" — an empty string is not the same as "not
    # supplied", and the sample request in the docs uses nulls for both.
    for _addr_field in ("billingAddress", "shippingAddress"):
        _supplied = frontend_data.get(_addr_field)
        if isinstance(_supplied, dict):
            _filtered = {
                k: v for k, v in _supplied.items()
                if k in PROCEED_ADDRESS_FIELDS and v not in (None, "")
            }
            if _filtered:
                payload[_addr_field] = _filtered

    # Raw payload override, same contract as /proceed: the page can send a
    # hand-edited body verbatim and only paymentInitiatorId is filled in.
    raw_payload = frontend_data.get("rawPayload")
    if isinstance(raw_payload, dict):
        payload = dict(raw_payload)
        payload.setdefault("paymentInitiatorId", cfg['initiator_id'])

    try:
        print(f"[Environment] Orchestrator payment: {current_env}")
        response = api_request('POST', f"{cfg['base_url']}/payments", headers, payload)
        try:
            body = response.json()
        except Exception:
            body = {"error": response.text}
        # The page needs to show exactly what went to Super, and the request
        # log is a separate screen — echo it back with the response.
        if isinstance(body, dict):
            body = dict(body)
            body["_sentPayload"] = payload
        return jsonify(body), response.status_code
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ── Stripe endpoints ──────────────────────────────────────────────────────────

@app.route('/stripe/create-payment-intent', methods=['POST'])
def create_payment_intent():
    """Create a Stripe PaymentIntent and return the client_secret to the frontend."""
    data = request.get_json() or {}
    amount = data.get('amount', 1000)  # amount in pence, default £10.00

    request_body = {
        'amount': amount,
        'currency': resolve_currency(data).lower(),
        'automatic_payment_methods': {'enabled': True},
        'setup_future_usage': 'off_session',
    }

    entry = {
        'id': str(uuid.uuid4()),
        'timestamp': datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.') + f"{datetime.utcnow().microsecond // 1000:03d}Z",
        'method': 'POST',
        'endpoint': '/v1/payment_intents  [Stripe]',
        'request_body': request_body,
        'status': None,
        'response_body': None,
    }

    try:
        intent = stripe.PaymentIntent.create(**request_body)

        response_body = {
            'id': intent.id,
            'amount': intent.amount,
            'currency': intent.currency,
            'status': intent.status,
            'client_secret': intent.client_secret,
        }

        entry['status'] = 200
        entry['response_body'] = response_body
        _add_log(entry)

        print(f"[Stripe] PaymentIntent created: {intent.id} — amount: {amount}p — status: {intent.status}")

        return jsonify({
            'client_secret': intent.client_secret,
            'payment_intent_id': intent.id,
            'amount': amount,
        })

    except stripe.error.StripeError as e:
        entry['status'] = 400
        entry['response_body'] = {'error': e.user_message}
        _add_log(entry)
        print(f"[Stripe] Error: {e.user_message}")
        return jsonify({'error': e.user_message}), 400

    except Exception as e:
        entry['status'] = 500
        entry['response_body'] = {'error': str(e)}
        _add_log(entry)
        return jsonify({'error': str(e)}), 500


@app.route('/stripe/create-setup-intent', methods=['POST'])
def create_setup_intent_stripe():
    """Create a Stripe Customer + SetupIntent to save a card without charging it."""

    entry = {
        'id': str(uuid.uuid4()),
        'timestamp': datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%S.') + f"{datetime.utcnow().microsecond // 1000:03d}Z",
        'method': 'POST',
        'endpoint': '/v1/setup_intents  [Stripe]',
        'request_body': {'automatic_payment_methods': {'enabled': True}},
        'status': None,
        'response_body': None,
    }

    try:
        # Step 1: Create a Stripe Customer to attach the saved card to
        customer = stripe.Customer.create()
        print(f"[Stripe] Customer created: {customer.id}")

        # Step 2: Create a SetupIntent attached to that customer
        setup_intent = stripe.SetupIntent.create(
            customer=customer.id,
            automatic_payment_methods={'enabled': True},
        )

        response_body = {
            'id': setup_intent.id,
            'status': setup_intent.status,
            'customer': customer.id,
            'client_secret': setup_intent.client_secret,
        }

        entry['status'] = 200
        entry['response_body'] = response_body
        _add_log(entry)

        print(f"[Stripe] SetupIntent created: {setup_intent.id} — customer: {customer.id} — status: {setup_intent.status}")

        return jsonify({
            'client_secret': setup_intent.client_secret,
            'setup_intent_id': setup_intent.id,
            'customer_id': customer.id,
        })

    except stripe.error.StripeError as e:
        entry['status'] = 400
        entry['response_body'] = {'error': e.user_message}
        _add_log(entry)
        print(f"[Stripe] Error: {e.user_message}")
        return jsonify({'error': e.user_message}), 400

    except Exception as e:
        entry['status'] = 500
        entry['response_body'] = {'error': str(e)}
        _add_log(entry)
        return jsonify({'error': str(e)}), 500


# ── Apple Pay domain verification ────────────────────────────────────────────
@app.route('/.well-known/apple-developer-merchantid-domain-association')
def apple_pay_domain_verification():
    """
    Serve the Apple Pay domain association file.
    Download this file from your payment processor (Super Payments / Stripe)
    and place it at backend/.well-known/apple-developer-merchantid-domain-association
    """
    well_known_dir = os.path.join(os.path.dirname(__file__), '.well-known')
    return send_from_directory(
        well_known_dir,
        'apple-developer-merchantid-domain-association',
        mimetype='text/plain'
    )


# ── Serve React build (production) ───────────────────────────────────────────
@app.route('/', defaults={'path': ''})
@app.route('/<path:path>')
def serve_react(path):
    """Serve the React production build for all non-API routes."""
    if path and os.path.exists(os.path.join(app.static_folder, path)):
        return send_from_directory(app.static_folder, path)
    return send_from_directory(app.static_folder, 'index.html')


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    app.run(host='0.0.0.0', port=port, debug=False, threaded=True)