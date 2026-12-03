/* Gospel Vault Academy — API backend (Cloudflare Pages Advanced Mode worker)
 * Rebuilt 2026-12-03 after the original source was lost (never committed to
 * git; deployed by hand to Cloudflare in an earlier session).
 *
 * Routes:
 *   GET  /api/config    - public app config (supabase url/anon key, founding-spot count)
 *   POST /api/checkout  - create a Stripe Checkout Session for lifetime access
 *   POST /api/portal    - create a Stripe Billing Portal session
 *   POST /api/chat      - proxy one turn to Claude for the MIDI Bot coach ("Jason")
 *   POST /api/feedback  - store in-app feedback
 *   POST /api/webhook   - Stripe webhook (checkout.session.completed, charge.refunded, subs)
 * Everything else falls through to the static site via env.ASSETS.
 *
 * Env vars (already configured on the Cloudflare Pages project):
 *   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY,
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, ANTHROPIC_API_KEY
 */

const LIFETIME_CAP = 200;
const LIFETIME_PROMISED = 126; /* founding spots promised outside the app */
const LIFETIME_PRICE = 50;     /* founding, dollars */
const LIFETIME_REGULAR_PRICE = 599;
const BOT_MONTH_CAP = 50;
const SITE_ORIGIN = 'https://academy.gospelmidivault.com';
const CLAUDE_MODEL = 'claude-haiku-5-5';

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function sbBase(env) {
  return String(env.SUPABASE_URL || '').replace(/\/+$/, '');
}

function adminHeaders(env, extra) {
  return Object.assign(
    {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY,
      'Content-Type': 'application/json',
    },
    extra || {}
  );
}

async function supaUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const r = await fetch(sbBase(env) + '/auth/v1/user', {
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token },
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  if (!j || !j.id) return null;
  return j;
}

async function getProfile(uid, env) {
  const r = await fetch(
    sbBase(env) + '/rest/v1/profiles?id=eq.' + encodeURIComponent(uid) + '&select=*',
    { headers: adminHeaders(env) }
  );
  if (!r.ok) return null;
  const rows = await r.json().catch(() => []);
  return rows && rows[0] ? rows[0] : null;
}

async function patchProfile(uid, patch, env) {
  return fetch(sbBase(env) + '/rest/v1/profiles?id=eq.' + encodeURIComponent(uid), {
    method: 'PATCH',
    headers: adminHeaders(env, { Prefer: 'return=minimal' }),
    body: JSON.stringify(patch),
  });
}

async function patchProfilesWhere(filterQS, patch, env) {
  return fetch(sbBase(env) + '/rest/v1/profiles?' + filterQS, {
    method: 'PATCH',
    headers: adminHeaders(env, { Prefer: 'return=minimal' }),
    body: JSON.stringify(patch),
  });
}

async function rpc(env, name, args) {
  const r = await fetch(sbBase(env) + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: adminHeaders(env),
    body: JSON.stringify(args || {}),
  });
  const j = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, value: j };
}

async function countLifetimeMembers(env) {
  const r = await fetch(
    sbBase(env) + '/rest/v1/profiles?select=id&subscription_status=eq.lifetime',
    { method: 'HEAD', headers: adminHeaders(env, { Prefer: 'count=exact' }) }
  );
  const range = r.headers.get('content-range') || '';
  const m = /\/(\d+)$/.exec(range);
  return m ? parseInt(m[1], 10) : 0;
}

/* ---------------- routes ---------------- */

async function apiConfig(env) {
  let left;
  try {
    const count = await countLifetimeMembers(env);
    left = Math.max(0, LIFETIME_CAP - LIFETIME_PROMISED - count);
  } catch (e) {
    left = 0;
  }
  return json({
    url: env.SUPABASE_URL,
    anon: env.SUPABASE_ANON_KEY,
    lifetime_left: left,
    lifetime_cap: LIFETIME_CAP,
    lifetime_price: LIFETIME_PRICE,
    lifetime_regular_price: LIFETIME_REGULAR_PRICE,
    bot_month: BOT_MONTH_CAP,
  });
}

async function apiCheckout(request, env) {
  const user = await supaUser(request, env);
  if (!user) return json({ error: 'Please sign in again.' }, 401);
  const body = await request.json().catch(() => ({}));
  if (body.plan !== 'lifetime') {
    return json({ error: 'That plan is not available right now.' }, 400);
  }
  const prof = await getProfile(user.id, env);
  if (!prof) return json({ error: 'Your account is not set up yet. Please contact support.' }, 400);
  if (prof.subscription_status === 'lifetime') {
    return json({ error: 'You already have lifetime access.' }, 400);
  }

  let spotsLeft = 0;
  try {
    const count = await countLifetimeMembers(env);
    spotsLeft = Math.max(0, LIFETIME_CAP - LIFETIME_PROMISED - count);
  } catch (e) {}
  const founding = body.tier === 'founding' && spotsLeft > 0;
  const amountCents = (founding ? LIFETIME_PRICE : LIFETIME_REGULAR_PRICE) * 100;
  const name = founding
    ? 'Gospel Vault Academy — Founding Member Lifetime Access'
    : 'Gospel Vault Academy — Lifetime Access';

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', SITE_ORIGIN + '/?checkout=success');
  params.set('cancel_url', SITE_ORIGIN + '/?checkout=cancel');
  params.set('client_reference_id', user.id);
  params.set('metadata[uid]', user.id);
  params.set('line_items[0][quantity]', '1');
  params.set('line_items[0][price_data][currency]', 'usd');
  params.set('line_items[0][price_data][unit_amount]', String(amountCents));
  params.set('line_items[0][price_data][product_data][name]', name);
  if (prof.stripe_customer_id) {
    params.set('customer', prof.stripe_customer_id);
  } else {
    params.set('customer_email', user.email || prof.email || '');
    params.set('customer_creation', 'always');
  }

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({ error: (j.error && j.error.message) || 'Could not start checkout.' }, 400);
  }
  return json({ url: j.url });
}

async function apiPortal(request, env) {
  const user = await supaUser(request, env);
  if (!user) return json({ error: 'Please sign in again.' }, 401);
  const prof = await getProfile(user.id, env);
  if (!prof || !prof.stripe_customer_id) {
    return json({ error: 'No billing account found yet.' }, 400);
  }
  const params = new URLSearchParams();
  params.set('customer', prof.stripe_customer_id);
  params.set('return_url', SITE_ORIGIN + '/');
  const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({ error: (j.error && j.error.message) || 'Could not open billing.' }, 400);
  }
  return json({ url: j.url });
}

async function apiChat(request, env) {
  const user = await supaUser(request, env);
  if (!user) return json({ code: 'session_expired' }, 401);
  const prof = await getProfile(user.id, env);
  if (!prof) return json({ code: 'session_expired' }, 401);

  const curMonth = new Date().toISOString().slice(0, 7);
  const used = prof.bot_month === curMonth ? prof.bot_used_month || 0 : 0;
  if (used >= BOT_MONTH_CAP) return json({ code: 'rate_limited', bot_left: 0 }, 429);

  const body = await request.json().catch(() => ({}));
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return json({ code: 'empty_completion' }, 400);

  const payload = {
    model: CLAUDE_MODEL,
    max_tokens: 1024,
    system: String(body.system || ''),
    messages: messages,
  };
  if (Array.isArray(body.tools) && body.tools.length) payload.tools = body.tools;

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    return json({ code: res.status === 429 ? 'rate_limited' : 'upstream_error' }, res.status === 429 ? 429 : 502);
  }

  let botLeft;
  try {
    const r = await rpc(env, 'bump_bot_usage', { p_uid: user.id, p_cap: BOT_MONTH_CAP });
    if (typeof r.value === 'number' && r.value >= 0) botLeft = r.value;
    else if (r.value === -2) botLeft = 0;
  } catch (e) {}

  return json({ content: j.content || [], bot_left: botLeft });
}

async function apiFeedback(request, env) {
  const user = await supaUser(request, env);
  if (!user) return json({ error: 'Please sign in again.' }, 401);
  const body = await request.json().catch(() => ({}));
  const kind = String(body.kind || 'idea').slice(0, 40);
  const message = String(body.message || '').slice(0, 4000);
  if (!message.trim()) return json({ error: 'Please enter a message.' }, 400);
  const meta = body.meta && typeof body.meta === 'object' ? body.meta : {};
  const r = await fetch(sbBase(env) + '/rest/v1/feedback', {
    method: 'POST',
    headers: adminHeaders(env, { Prefer: 'return=minimal' }),
    body: JSON.stringify({ user_id: user.id, email: user.email, kind, message, meta }),
  });
  if (!r.ok) return json({ error: 'Could not send feedback.' }, 500);
  return json({ ok: true });
}

async function verifyStripeSig(payload, sigHeader, secret) {
  if (!sigHeader) return false;
  const parts = {};
  sigHeader.split(',').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i)] = p.slice(i + 1);
  });
  const t = parts.t,
    v1 = parts.v1;
  if (!t || !v1) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(t + '.' + payload));
  const hex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  if (hex.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}

async function apiWebhook(request, env) {
  const sig = request.headers.get('stripe-signature') || '';
  const payload = await request.text();
  const ok = await verifyStripeSig(payload, sig, env.STRIPE_WEBHOOK_SECRET);
  if (!ok) return new Response('bad signature', { status: 400 });

  let evt;
  try {
    evt = JSON.parse(payload);
  } catch (e) {
    return new Response('bad json', { status: 400 });
  }

  try {
    if (evt.type === 'checkout.session.completed') {
      const s = evt.data.object;
      const uid = (s.metadata && s.metadata.uid) || s.client_reference_id;
      if (uid) {
        if (s.customer) await patchProfile(uid, { stripe_customer_id: s.customer }, env);
        if (s.mode === 'payment' && s.payment_status === 'paid') {
          await rpc(env, 'grant_lifetime', {
            p_uid: uid,
            p_pi: s.payment_intent || '',
            p_cap: LIFETIME_CAP - LIFETIME_PROMISED,
          });
        }
      }
    } else if (evt.type === 'charge.refunded') {
      const c = evt.data.object;
      if (c.customer) {
        await patchProfilesWhere(
          'stripe_customer_id=eq.' + encodeURIComponent(c.customer),
          { subscription_status: 'none', lifetime_at: null, lifetime_payment_intent: null },
          env
        );
      }
    } else if (evt.type && evt.type.indexOf('customer.subscription.') === 0) {
      const sub = evt.data.object;
      const uid = sub.metadata && sub.metadata.uid;
      if (uid) {
        await patchProfile(
          uid,
          {
            subscription_status: sub.status,
            current_period_end: sub.current_period_end
              ? new Date(sub.current_period_end * 1000).toISOString()
              : null,
            stripe_subscription_id: sub.id,
          },
          env
        );
      }
    }
  } catch (e) {
    /* swallow — Stripe retries on non-2xx, but a processing bug shouldn't wedge the retry loop forever */
  }
  return new Response('ok');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/config' && request.method === 'GET') return await apiConfig(env);
      if (p === '/api/checkout' && request.method === 'POST') return await apiCheckout(request, env);
      if (p === '/api/portal' && request.method === 'POST') return await apiPortal(request, env);
      if (p === '/api/chat' && request.method === 'POST') return await apiChat(request, env);
      if (p === '/api/feedback' && request.method === 'POST') return await apiFeedback(request, env);
      if (p === '/api/webhook' && request.method === 'POST') return await apiWebhook(request, env);
    } catch (err) {
      return json({ error: 'Server error. Please try again.' }, 500);
    }
    return env.ASSETS.fetch(request);
  },
};
