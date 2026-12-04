/* Gospel Vault Academy — API backend (Cloudflare Pages Advanced Mode worker)
 * Rebuilt 2026-12-03 after the original source was lost (never committed to
 * git; deployed by hand to Cloudflare in an earlier session).
 * Switched 2026-12-03 from a one-time "lifetime access" purchase to a $50/mo
 * recurring membership (Stripe Price price_1Uim61RqgUQVzBeluUegAeEZ), with a
 * 3-day free trial built into the subscription itself.
 *
 * Routes:
 *   GET  /api/config      - public app config (supabase url/anon key, bot cap)
 *   POST /api/start-trial - create a Stripe Checkout Session (subscription mode,
 *                           3-day trial) to start membership at signup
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

const MEMBERSHIP_PRICE_ID = 'price_1Uim61RqgUQVzBeluUegAeEZ'; /* $50/mo recurring */
const TRIAL_DAYS = 3;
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

/* ---------------- routes ---------------- */

async function apiConfig(env) {
  return json({
    url: env.SUPABASE_URL,
    anon: env.SUPABASE_ANON_KEY,
    bot_month: BOT_MONTH_CAP,
  });
}

async function apiStartTrial(request, env) {
  const user = await supaUser(request, env);
  if (!user) return json({ error: 'Please sign in again.' }, 401);
  let prof = await getProfile(user.id, env);
  if (!prof) return json({ error: 'Your account is not set up yet. Please contact support.' }, 400);
  if (prof.subscription_status === 'lifetime' || prof.subscription_status === 'active' || prof.subscription_status === 'trialing') {
    return json({ error: 'You already have an active membership.' }, 400);
  }

  let customerId = prof.stripe_customer_id;
  if (!customerId) {
    const cparams = new URLSearchParams();
    cparams.set('email', user.email || prof.email || '');
    cparams.set('metadata[uid]', user.id);
    const cres = await fetch('https://api.stripe.com/v1/customers', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: cparams,
    });
    const cj = await cres.json().catch(() => ({}));
    if (!cres.ok) {
      return json({ error: (cj.error && cj.error.message) || 'Could not set up billing.' }, 400);
    }
    customerId = cj.id;
    await patchProfile(user.id, { stripe_customer_id: customerId }, env);
  }

  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('customer', customerId);
  params.set('success_url', SITE_ORIGIN + '/?cardsaved=1');
  params.set('cancel_url', SITE_ORIGIN + '/?cardcancel=1');
  params.set('client_reference_id', user.id);
  params.set('metadata[uid]', user.id);
  params.set('line_items[0][price]', MEMBERSHIP_PRICE_ID);
  params.set('line_items[0][quantity]', '1');
  params.set('subscription_data[trial_period_days]', String(TRIAL_DAYS));
  params.set('subscription_data[metadata][uid]', user.id);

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
      if (uid && s.customer) {
        /* subscription status itself is driven by the customer.subscription.*
         * events below (sub.metadata.uid); here we just make sure the
         * customer id is on file. */
        await patchProfile(uid, { stripe_customer_id: s.customer }, env);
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


/* ---------------- Reskin patch layer ----------------
 * Applies the Duolingo-style UI reskin (chunky tactile buttons, winding
 * lesson path, celebratory lesson-complete screen, Web MIDI input) to the
 * stored /index.html asset at request time, as a set of exact string
 * replacements. This avoids re-uploading the (large) index.html asset —
 * the stored asset stays the pre-reskin version, and the patches below,
 * extracted verbatim from git commit 84fe365, are applied on every GET.
 * If any old-text anchor is not found in the live asset (meaning the
 * stored asset no longer matches what these patches expect), that single
 * patch is skipped and the rest still apply, so a drifted asset degrades
 * gracefully instead of breaking the page.
 */
const RESKIN_PATCHES = [["html.app body{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:pan-x pan-y}\nhtml.app input,html.app textarea{-webkit-user-select:text;user-select:text}\nhtml.app *{-webkit-tap-highlight-color:transparent}\n</style>\n<script>\n/* installed (Home Screen) app: behave like a native app, no pinch zoom or page bounce */", "html.app body{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:pan-x pan-y}\nhtml.app input,html.app textarea{-webkit-user-select:text;user-select:text}\nhtml.app *{-webkit-tap-highlight-color:transparent}\n\n/* ---- tactile 3D press system (chunky, bouncy — reskin pass) ---- */\n@keyframes dPop{0%{transform:scale(.6);opacity:0}60%{transform:scale(1.08);opacity:1}100%{transform:scale(1);opacity:1}}\n@keyframes dBounce{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}\n.btn{box-shadow:0 5px 0 color-mix(in srgb, var(--amber) 55%, #000), 0 10px 20px color-mix(in srgb, var(--amber) 26%, transparent)}\n.btn:active{transform:translateY(4px); box-shadow:0 1px 0 color-mix(in srgb, var(--amber) 55%, #000)}\n.btn.alt{box-shadow:0 5px 0 color-mix(in srgb, var(--sky) 55%, #000), 0 10px 20px color-mix(in srgb, var(--sky) 28%, transparent)}\n.btn.alt:active{box-shadow:0 1px 0 color-mix(in srgb, var(--sky) 55%, #000)}\n.btn.mint{box-shadow:0 5px 0 color-mix(in srgb, var(--mint) 55%, #000)}\n.btn.mint:active{box-shadow:0 1px 0 color-mix(in srgb, var(--mint) 55%, #000)}\n.lrow,.pchip,.chord{transition:transform .1s ease, box-shadow .1s ease}\n.lrow:active,.pchip:active,.chord:active{transform:translateY(2px)}\n@media (hover:hover){ .lrow:hover,.pchip:hover,.chord:hover{border-color:color-mix(in srgb, var(--amber) 45%, var(--line))} }\n\n/* winding lesson path (Learn tab) */\n.pathwrap{display:flex; flex-direction:column; align-items:center; padding-top:6px}\n.pathnode{display:flex; flex-direction:column; align-items:center; width:190px; max-width:72vw; text-align:center; position:relative; border:0; background:transparent; padding:0; margin-top:32px; color:inherit}\n.pathnode:first-of-type{margin-top:6px}\n.pnbtn{position:relative; width:64px; height:64px; border-radius:50%; display:grid; place-items:center; flex:none; color:var(--muted); background:var(--surface2);\n  box-shadow:0 5px 0 color-mix(in srgb, var(--line) 200%, #000 15%), var(--shadow-sm); transition:transform .1s ease, box-shadow .1s ease}\n.pathnode:active .pnbtn{transform:translateY(4px); box-shadow:0 1px 0 color-mix(in srgb, var(--line) 200%, #000 15%)}\n.pathnode.done .pnbtn{background:var(--mint); color:var(--mint-ink); box-shadow:0 5px 0 color-mix(in srgb, var(--mint) 60%, #000)}\n.pathnode.done:active .pnbtn{box-shadow:0 1px 0 color-mix(in srgb, var(--mint) 60%, #000)}\n.pathnode.next .pnbtn{background:var(--amber); color:var(--amber-ink); box-shadow:0 5px 0 color-mix(in srgb, var(--amber) 60%, #000)}\n.pathnode.next:active .pnbtn{box-shadow:0 1px 0 color-mix(in srgb, var(--amber) 60%, #000)}\n.pathnode.locked{opacity:.66}\n.pathnode.locked .pnbtn{background:var(--surface2); color:var(--line); box-shadow:0 5px 0 color-mix(in srgb, var(--line) 160%, #000 8%)}\n.pnbtn svg{width:26px; height:26px}\n.pnlabel{margin-top:9px}\n.pnlabel b{display:block; font-size:14px; font-weight:800; line-height:1.22; color:var(--text)}\n.pnlabel span{display:block; font-size:12px; color:var(--muted); margin-top:2px; line-height:1.3}\n.pntag{position:absolute; top:-14px; left:50%; transform:translateX(-50%); background:var(--surface); color:var(--mint); border:2px solid var(--mint); border-radius:10px; padding:4px 10px; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.04em; white-space:nowrap; z-index:2}\n.pntag::after{content:\"\"; position:absolute; left:50%; bottom:-7px; width:0; height:0; margin-left:-6px; border:6px solid transparent; border-top-color:var(--mint)}\n.unitband{width:100%; max-width:280px; margin:26px auto 8px; border-radius:18px; background:linear-gradient(160deg, var(--hero-a), var(--hero-b)); color:#fff; padding:14px 18px; text-align:center; box-shadow:var(--shadow-md)}\n.unitband:first-child{margin-top:4px}\n.unitband b{display:block; font-family:var(--display); font-stretch:88%; font-size:15px; text-transform:uppercase; letter-spacing:.03em}\n.unitband span{font-size:12px; color:var(--hero-muted)}\n@media (prefers-reduced-motion: no-preference){\n  .pathnode.next .pnbtn{animation:dBounce 1.8s ease-in-out infinite}\n  .pntag{animation:dBounce 1.6s ease-in-out infinite}\n  .celebrate{animation:dPop .5s cubic-bezier(.34,1.56,.64,1) both}\n}\n@keyframes confettiFall{0%{transform:translateY(-16px) rotate(0deg); opacity:1}100%{transform:translateY(160px) rotate(420deg); opacity:0}}\n.confetti{position:relative}\n.confetti i{position:absolute; top:-10px; width:8px; height:14px; border-radius:2px; animation:confettiFall 1.05s ease-in forwards; pointer-events:none}\n@media (prefers-reduced-motion: reduce){ .confetti i{display:none} }\n</style>\n<script>\n/* installed (Home Screen) app: behave like a native app, no pinch zoom or page bounce */"], ["/* ---------- keyboard component ---------- */\nvar LOW=36,HIGH=83,WW=27,BW=18,KM={};\nfunction isBlack(m){return[1,3,6,8,10].indexOf(m%12)>=0}\nfunction kbdMarkup(id,compact){return '<div class=\"kbd-scroll'+(compact?' compact':'')+'\" id=\"'+id+'-s\" tabindex=\"0\" aria-label=\"Piano keyboard, C2 to B5. Scroll sideways to see every key.\"><div class=\"kbd\" id=\"'+id+'\"></div></div>'}\nfunction mountKbd(id,onTap,compact){\n  var host=$(id),scroller=$(id+'-s'),els={},xs={},wi=0,frag=document.createDocumentFragment(),userScroll=false;\n  var ww=compact?20:WW,bw=compact?14:BW,kh=compact?118:158;\n  host.style.height=kh+'px';", "/* ---------- keyboard component ---------- */\nvar LOW=36,HIGH=83,WW=27,BW=18,KM={};\nfunction isBlack(m){return[1,3,6,8,10].indexOf(m%12)>=0}\n/* ---- Web MIDI hardware input: whatever the on-screen keyboard currently taps into, a real MIDI keyboard taps into too ---- */\nvar CURRENT_TAP=null,MIDI_STATE='unsupported',MIDI_DEVICE='';\nfunction midiStatusText(){\n  if(MIDI_STATE==='unsupported')return 'Not supported in this browser';\n  if(MIDI_STATE==='denied')return 'Permission denied';\n  if(MIDI_STATE==='connected')return 'Connected: '+MIDI_DEVICE;\n  return 'No MIDI keyboard connected';\n}\nfunction onMIDIMessage(e){\n  var d=e.data;if(!d||d.length<3)return;\n  var cmd=d[0]&0xF0,note=d[1],vel=d[2];\n  if(cmd===0x90&&vel>0&&CURRENT_TAP&&note>=0&&note<=127)CURRENT_TAP(Math.max(LOW,Math.min(HIGH,note)));\n}\nfunction wireMidiInput(input){\n  input.onmidimessage=onMIDIMessage;\n}\nfunction midiPortName(access){\n  var first=Array.from(access.inputs.values())[0];\n  return first?(first.name||'MIDI keyboard'):'';\n}\nfunction initMIDI(){\n  if(!navigator.requestMIDIAccess){MIDI_STATE='unsupported';return}\n  navigator.requestMIDIAccess().then(function(access){\n    Array.from(access.inputs.values()).forEach(wireMidiInput);\n    MIDI_DEVICE=midiPortName(access);\n    MIDI_STATE=access.inputs.size?'connected':'none';\n    access.onstatechange=function(ev){\n      var p=ev.port;if(!p||p.type!=='input')return;\n      if(p.state==='connected'){wireMidiInput(p);MIDI_DEVICE=p.name||MIDI_DEVICE;MIDI_STATE='connected'}\n      else if(p.state==='disconnected'){MIDI_STATE=access.inputs.size?'connected':'none'}\n      if($('stMidiStatus'))$('stMidiStatus').textContent=midiStatusText();\n    };\n    if($('stMidiStatus'))$('stMidiStatus').textContent=midiStatusText();\n  }).catch(function(){MIDI_STATE='denied';if($('stMidiStatus'))$('stMidiStatus').textContent=midiStatusText()});\n}\nfunction kbdMarkup(id,compact){return '<div class=\"kbd-scroll'+(compact?' compact':'')+'\" id=\"'+id+'-s\" tabindex=\"0\" aria-label=\"Piano keyboard, C2 to B5. Scroll sideways to see every key.\"><div class=\"kbd\" id=\"'+id+'\"></div></div>'}\nfunction mountKbd(id,onTap,compact){\n  CURRENT_TAP=onTap;\n  var host=$(id),scroller=$(id+'-s'),els={},xs={},wi=0,frag=document.createDocumentFragment(),userScroll=false;\n  var ww=compact?20:WW,bw=compact?14:BW,kh=compact?118:158;\n  host.style.height=kh+'px';"], ["  if(nxt)h+='<div class=\"row\"><button class=\"btn\" id=\"cont\" type=\"button\">'+(S.done[nxt]&&needsCheck(lessonById(nxt))&&!S.mastered[nxt]?'Mastery check: ':(done||Object.keys(S.done).length?'Continue: ':'Start: '))+lessonById(nxt).t+'</button></div>';\n  h+='</div>';\n  var sel=Math.max(0,LEVELS.indexOf(S.level||'Beginner')),order=[sel];\n  order.forEach(function(li){\n    var name=LEVELS[li];\n    h+='<section class=\"lvlsec\"><div class=\"lvlhead\"><h3>'+name+'</h3>'+''+'</div>';\n    LESSONS.filter(function(l){return l.lvl===li}).forEach(function(l){\n      var open=lessonOpen(l),mast=isMastered(l),pend=!!S.done[l.id]&&!mast,cls='lrow'+(mast?' done':(l.id===nxt?' next':''))+(open?'':' locked');\n      h+='<button type=\"button\" class=\"'+cls+'\" data-l=\"'+l.id+'\"><span class=\"st\">'+(mast?'✓':(open?LESSONS.indexOf(l)+1:'')) +(!open?lockSvg.replace('class=\"lock\"','class=\"lock\" style=\"margin:0\"'):'')+'</span><span><b>'+l.t+(l.scale?'<span class=\"tg2\">Scale</span>':'')+(pend?'<span class=\"tg2\">Check due</span>':'')+'</b><span class=\"s\">'+(open?l.s:(trialLessonLocked(l)?'Subscribe to unlock':lockMsg(l)).replace(' this one.',' this lesson.').replace('to unlock this lesson.','to unlock'))+'</span></span><span class=\"go\" aria-hidden=\"true\">›</span></button>';\n    });\n    h+='</section>';\n  });\n  $('view').innerHTML=h;\n  wireInstallBanner();\n  $('retake').onclick=startQuiz;\n  Array.prototype.forEach.call(document.querySelectorAll('#lvlseg button'),function(b){\n    b.onclick=function(){S.level=b.dataset.lv;save();renderLearn();var sc=document.querySelector('.lvlsec');if(sc){window.scrollTo(0,0)}};\n  });\n  if($('cont'))$('cont').onclick=function(){if(S.done[nxt]&&needsCheck(lessonById(nxt))&&!S.mastered[nxt])startMastery(nxt);else openLesson(nxt)};\n  Array.prototype.forEach.call(document.querySelectorAll('.lrow'),function(b){\n    b.onclick=function(){var l=lessonById(b.dataset.l);if(!lessonOpen(l))return trialLessonLocked(l)?openPlans('Your trial includes every Beginner lesson and the first '+TRIAL_LESSONS+' Intermediate and Advanced lessons.','Unlock this lesson'):toast(lockMsg(l));if(S.done[l.id]&&needsCheck(l)&&!S.mastered[l.id])return startMastery(l.id);openLesson(l.id)};\n  });\n}", "  if(nxt)h+='<div class=\"row\"><button class=\"btn\" id=\"cont\" type=\"button\">'+(S.done[nxt]&&needsCheck(lessonById(nxt))&&!S.mastered[nxt]?'Mastery check: ':(done||Object.keys(S.done).length?'Continue: ':'Start: '))+lessonById(nxt).t+'</button></div>';\n  h+='</div>';\n  var sel=Math.max(0,LEVELS.indexOf(S.level||'Beginner')),order=[sel];\n  var LVLSUB=['Keys, scales and your first chords','Numbers, 7ths and turnarounds','Reharm, voicings and color tones'];\n  var checkIcon='<svg viewBox=\"0 0 24 24\" fill=\"none\" aria-hidden=\"true\"><path d=\"M5 13l4 4L19 7\" stroke=\"currentColor\" stroke-width=\"3\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/></svg>';\n  var playIcon='<svg viewBox=\"0 0 24 24\" fill=\"currentColor\" aria-hidden=\"true\"><path d=\"M8 5v14l11-7z\"/></svg>';\n  function pathOffset(i){var c=i%8;return [0,1,2,1,0,-1,-2,-1][c]*34}\n  order.forEach(function(li){\n    var name=LEVELS[li];\n    h+='<div class=\"unitband\"><b>'+name+'</b><span>'+(LVLSUB[li]||'')+'</span></div><div class=\"pathwrap\">';\n    LESSONS.filter(function(l){return l.lvl===li}).forEach(function(l,idx){\n      var open=lessonOpen(l),mast=isMastered(l),pend=!!S.done[l.id]&&!mast,isNext=l.id===nxt;\n      var cls='pathnode'+(mast?' done':(isNext?' next':''))+(open?'':' locked');\n      var icon=mast?checkIcon:(!open?lockSvg.replace('class=\"lock\"','class=\"lock\" width=\"20\" height=\"22\"'):(isNext?playIcon:(idx+1)));\n      var sub=open?l.s:(trialLessonLocked(l)?'Subscribe to unlock':lockMsg(l)).replace(' this one.',' this lesson.').replace('to unlock this lesson.','to unlock');\n      h+='<button type=\"button\" class=\"'+cls+'\" data-l=\"'+l.id+'\" style=\"transform:translateX('+pathOffset(idx)+'px)\">'+\n        (isNext?'<span class=\"pntag\" aria-hidden=\"true\">Start</span>':'')+\n        '<span class=\"pnbtn\" aria-hidden=\"true\">'+icon+'</span>'+\n        '<span class=\"pnlabel\"><b>'+l.t+(l.scale?'<span class=\"tg2\">Scale</span>':'')+(pend?'<span class=\"tg2\">Check due</span>':'')+'</b><span>'+sub+'</span></span>'+\n        '</button>';\n    });\n    h+='</div>';\n  });\n  $('view').innerHTML=h;\n  wireInstallBanner();\n  $('retake').onclick=startQuiz;\n  Array.prototype.forEach.call(document.querySelectorAll('#lvlseg button'),function(b){\n    b.onclick=function(){S.level=b.dataset.lv;save();renderLearn();var sc=document.querySelector('.unitband');if(sc){window.scrollTo(0,0)}};\n  });\n  if($('cont'))$('cont').onclick=function(){if(S.done[nxt]&&needsCheck(lessonById(nxt))&&!S.mastered[nxt])startMastery(nxt);else openLesson(nxt)};\n  Array.prototype.forEach.call(document.querySelectorAll('.pathnode'),function(b){\n    b.onclick=function(){var l=lessonById(b.dataset.l);if(!lessonOpen(l))return trialLessonLocked(l)?openPlans('Your trial includes every Beginner lesson and the first '+TRIAL_LESSONS+' Intermediate and Advanced lessons.','Unlock this lesson'):toast(lockMsg(l));if(S.done[l.id]&&needsCheck(l)&&!S.mastered[l.id])return startMastery(l.id);openLesson(l.id)};\n  });\n}"], ["}\nfunction drillBubble(l){return DRILLS[l.id]?'<div class=\"stack\" style=\"margin-top:2px\">'+jbubble(esc(DRILLS[l.id]),'Jason · 5-minute drill')+'</div>':''}\n\nfunction renderLessonDone(){\n  var l=curLesson(),nx=nextLessonId();\n  $('view').innerHTML='<div class=\"card stack\"><p class=\"eyebrow\">Lesson finished</p><h2>'+l.t+'</h2><p class=\"muted\">Nice work. Try it again in another key from the key row, or move on.</p>'+drillBubble(l)+'<div class=\"row\">'+\n    (nx?'<button class=\"btn\" id=\"dnext\" type=\"button\">Next: '+lessonById(nx).t+'</button>':'')+\n    '<button class=\"btn ghost\" id=\"dback\" type=\"button\">Back to lessons</button><button class=\"btn ghost\" id=\"dagain\" type=\"button\">Redo this lesson</button></div></div>';\n  if($('dnext'))$('dnext').onclick=function(){openLesson(nx)};", "}\nfunction drillBubble(l){return DRILLS[l.id]?'<div class=\"stack\" style=\"margin-top:2px\">'+jbubble(esc(DRILLS[l.id]),'Jason · 5-minute drill')+'</div>':''}\n\nvar CONFETTI_COLORS=['var(--amber)','var(--mint)','var(--sky)','var(--rose)'];\nfunction confettiHtml(n){\n  var h='<div class=\"confetti\" aria-hidden=\"true\">';\n  for(var i=0;i<n;i++){\n    var left=4+Math.random()*92,delay=(Math.random()*.25).toFixed(2),rot=Math.floor(Math.random()*360);\n    h+='<i style=\"left:'+left+'%; background:'+CONFETTI_COLORS[i%CONFETTI_COLORS.length]+'; animation-delay:'+delay+'s; transform:rotate('+rot+'deg)\"></i>';\n  }\n  return h+'</div>';\n}\nfunction renderLessonDone(){\n  var l=curLesson(),nx=nextLessonId();\n  $('view').innerHTML='<div class=\"card stack celebrate\">'+confettiHtml(18)+'<p class=\"eyebrow\">Lesson finished</p><h2>'+l.t+'</h2><p class=\"muted\">Nice work. Try it again in another key from the key row, or move on.</p>'+drillBubble(l)+'<div class=\"row\">'+\n    (nx?'<button class=\"btn\" id=\"dnext\" type=\"button\">Next: '+lessonById(nx).t+'</button>':'')+\n    '<button class=\"btn ghost\" id=\"dback\" type=\"button\">Back to lessons</button><button class=\"btn ghost\" id=\"dagain\" type=\"button\">Redo this lesson</button></div></div>';\n  if($('dnext'))$('dnext').onclick=function(){openLesson(nx)};"], ["    if(resumed&&S.view!=='learn')toast('Welcome back. You are right where you left off.');\n    maybeTour();\n    maybeWhatsNew();\n  }else{render();renderAcct()}\n}\nfunction afterSignIn(){", "    if(resumed&&S.view!=='learn')toast('Welcome back. You are right where you left off.');\n    maybeTour();\n    maybeWhatsNew();\n    initMIDI();\n  }else{render();renderAcct()}\n}\nfunction afterSignIn(){"], ["      '<p class=\"hint\">Your progress is saved to your account and follows you to any device.</p></div>'+\n      '<div class=\"card stack\"><p class=\"eyebrow\">Preferences</p><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>Key labels</b><span class=\"muted\" style=\"display:block;font-size:13px\">What shows on the keyboard</span></span>'+\n      '<div class=\"seg\" role=\"group\" aria-label=\"Key labels\"><button type=\"button\" id=\"stLN\" aria-pressed=\"'+(S.labels==='names')+'\">Notes</button><button type=\"button\" id=\"stLU\" aria-pressed=\"'+(S.labels==='nums')+'\">Numbers</button></div></div></div>'+\n      '<div class=\"card stack\"><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>Jason\\'s voice</b><span class=\"muted\" style=\"display:block;font-size:13px\">Hear him in the quick tour</span></span><div class=\"seg\" role=\"group\" aria-label=\"Jason voice\"><button type=\"button\" id=\"stVoxOn\" aria-pressed=\"'+voiceOn()+'\">On</button><button type=\"button\" id=\"stVoxOff\" aria-pressed=\"'+(!voiceOn())+'\">Off</button></div></div><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>Coach Jason reactions</b><span class=\"muted\" style=\"display:block;font-size:13px\">A quick cheer or tip when you answer</span></span><div class=\"seg\" role=\"group\" aria-label=\"Coach reactions\"><button type=\"button\" id=\"stCoachOn\" aria-pressed=\"'+coachOn()+'\">On</button><button type=\"button\" id=\"stCoachOff\" aria-pressed=\"'+(!coachOn())+'\">Off</button></div></div></div>'+\n      (isStandalone()?'':'<div class=\"card stack\" id=\"stInstCard\"><p class=\"eyebrow\">Install the app</p><p class=\"muted\">'+installHow()+'</p>'+(!isIOS()&&instEvt?'<button class=\"btn\" id=\"stInst\" type=\"button\">Add to home screen</button>':'')+'</div>')+\n      '<div class=\"card stack\"><p class=\"eyebrow\">Help</p>'+", "      '<p class=\"hint\">Your progress is saved to your account and follows you to any device.</p></div>'+\n      '<div class=\"card stack\"><p class=\"eyebrow\">Preferences</p><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>Key labels</b><span class=\"muted\" style=\"display:block;font-size:13px\">What shows on the keyboard</span></span>'+\n      '<div class=\"seg\" role=\"group\" aria-label=\"Key labels\"><button type=\"button\" id=\"stLN\" aria-pressed=\"'+(S.labels==='names')+'\">Notes</button><button type=\"button\" id=\"stLU\" aria-pressed=\"'+(S.labels==='nums')+'\">Numbers</button></div></div></div>'+\n      '<div class=\"card stack\"><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>MIDI keyboard</b><span class=\"muted\" style=\"display:block;font-size:13px\" id=\"stMidiStatus\">'+esc(midiStatusText())+'</span></span>'+(MIDI_STATE==='unsupported'?'':'<button class=\"btn ghost\" id=\"stMidiRetry\" type=\"button\">'+(MIDI_STATE==='connected'?'Refresh':'Connect')+'</button>')+'</div><p class=\"hint\">Plug in a USB or Bluetooth MIDI keyboard and play it anywhere you can tap the on-screen keys.</p></div>'+\n      '<div class=\"card stack\"><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>Jason\\'s voice</b><span class=\"muted\" style=\"display:block;font-size:13px\">Hear him in the quick tour</span></span><div class=\"seg\" role=\"group\" aria-label=\"Jason voice\"><button type=\"button\" id=\"stVoxOn\" aria-pressed=\"'+voiceOn()+'\">On</button><button type=\"button\" id=\"stVoxOff\" aria-pressed=\"'+(!voiceOn())+'\">Off</button></div></div><div class=\"row\" style=\"justify-content:space-between;align-items:center\"><span><b>Coach Jason reactions</b><span class=\"muted\" style=\"display:block;font-size:13px\">A quick cheer or tip when you answer</span></span><div class=\"seg\" role=\"group\" aria-label=\"Coach reactions\"><button type=\"button\" id=\"stCoachOn\" aria-pressed=\"'+coachOn()+'\">On</button><button type=\"button\" id=\"stCoachOff\" aria-pressed=\"'+(!coachOn())+'\">Off</button></div></div></div>'+\n      (isStandalone()?'':'<div class=\"card stack\" id=\"stInstCard\"><p class=\"eyebrow\">Install the app</p><p class=\"muted\">'+installHow()+'</p>'+(!isIOS()&&instEvt?'<button class=\"btn\" id=\"stInst\" type=\"button\">Add to home screen</button>':'')+'</div>')+\n      '<div class=\"card stack\"><p class=\"eyebrow\">Help</p>'+"], ["    if($('stSub'))$('stSub').onclick=openPlans;\n    $('stLN').onclick=function(){S.labels='names';save();drawSettings()};\n    $('stLU').onclick=function(){S.labels='nums';save();drawSettings()};\n    $('stVoxOn').onclick=function(){voiceSet(true);drawSettings()};\n    $('stVoxOff').onclick=function(){voiceSet(false);drawSettings()};\n    $('stCoachOn').onclick=function(){coachSet(true);drawSettings()};\n", "    if($('stSub'))$('stSub').onclick=openPlans;\n    $('stLN').onclick=function(){S.labels='names';save();drawSettings()};\n    $('stLU').onclick=function(){S.labels='nums';save();drawSettings()};\n    if($('stMidiRetry'))$('stMidiRetry').onclick=function(){initMIDI();drawSettings()};\n    $('stVoxOn').onclick=function(){voiceSet(true);drawSettings()};\n    $('stVoxOff').onclick=function(){voiceSet(false);drawSettings()};\n    $('stCoachOn').onclick=function(){coachSet(true);drawSettings()};\n"], ["html.app body{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:pan-x pan-y}\nhtml.app input,html.app textarea{-webkit-user-select:text;user-select:text}\nhtml.app *{-webkit-tap-highlight-color:transparent}\n\n/* ---- tactile 3D press system (chunky, bouncy — reskin pass) ---- */\n@keyframes dPop{0%{transform:scale(.6);opacity:0}60%{transform:scale(1.08);opacity:1}100%{transform:scale(1);opacity:1}}\n@keyframes dBounce{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}\n.btn{box-shadow:0 5px 0 color-mix(in srgb, var(--amber) 55%, #000), 0 10px 20px color-mix(in srgb, var(--amber) 26%, transparent)}\n.btn:active{transform:translateY(4px); box-shadow:0 1px 0 color-mix(in srgb, var(--amber) 55%, #000)}\n.btn.alt{box-shadow:0 5px 0 color-mix(in srgb, var(--sky) 55%, #000), 0 10px 20px color-mix(in srgb, var(--sky) 28%, transparent)}\n.btn.alt:active{box-shadow:0 1px 0 color-mix(in srgb, var(--sky) 55%, #000)}\n.btn.mint{box-shadow:0 5px 0 color-mix(in srgb, var(--mint) 55%, #000)}\n.btn.mint:active{box-shadow:0 1px 0 color-mix(in srgb, var(--mint) 55%, #000)}\n.lrow,.pchip,.chord{transition:transform .1s ease, box-shadow .1s ease}\n.lrow:active,.pchip:active,.chord:active{transform:translateY(2px)}\n@media (hover:hover){ .lrow:hover,.pchip:hover,.chord:hover{border-color:color-mix(in srgb, var(--amber) 45%, var(--line))} }\n\n/* winding lesson path (Learn tab) */\n.pathwrap{display:flex; flex-direction:column; align-items:center; padding-top:6px}\n.pathnode{display:flex; flex-direction:column; align-items:center; width:190px; max-width:72vw; text-align:center; position:relative; border:0; background:transparent; padding:0; margin-top:32px; color:inherit}\n.pathnode:first-of-type{margin-top:6px}\n.pnbtn{position:relative; width:64px; height:64px; border-radius:50%; display:grid; place-items:center; flex:none; color:var(--muted); background:var(--surface2);\n  box-shadow:0 5px 0 color-mix(in srgb, var(--line) 200%, #000 15%), var(--shadow-sm); transition:transform .1s ease, box-shadow .1s ease}\n.pathnode:active .pnbtn{transform:translateY(4px); box-shadow:0 1px 0 color-mix(in srgb, var(--line) 200%, #000 15%)}\n.pathnode.done .pnbtn{background:var(--mint); color:var(--mint-ink); box-shadow:0 5px 0 color-mix(in srgb, var(--mint) 60%, #000)}\n.pathnode.done:active .pnbtn{box-shadow:0 1px 0 color-mix(in srgb, var(--mint) 60%, #000)}\n.pathnode.next .pnbtn{background:var(--amber); color:var(--amber-ink); box-shadow:0 5px 0 color-mix(in srgb, var(--amber) 60%, #000)}\n.pathnode.next:active .pnbtn{box-shadow:0 1px 0 color-mix(in srgb, var(--amber) 60%, #000)}\n.pathnode.locked{opacity:.66}\n.pathnode.locked .pnbtn{background:var(--surface2); color:var(--line); box-shadow:0 5px 0 color-mix(in srgb, var(--line) 160%, #000 8%)}\n.pnbtn svg{width:26px; height:26px}\n.pnlabel{margin-top:9px}\n.pnlabel b{display:block; font-size:14px; font-weight:800; line-height:1.22; color:var(--text)}\n.pnlabel span{display:block; font-size:12px; color:var(--muted); margin-top:2px; line-height:1.3}\n.pntag{position:absolute; top:-14px; left:50%; transform:translateX(-50%); background:var(--surface); color:var(--mint); border:2px solid var(--mint); border-radius:10px; padding:4px 10px; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.04em; white-space:nowrap; z-index:2}\n.pntag::after{content:\"\"; position:absolute; left:50%; bottom:-7px; width:0; height:0; margin-left:-6px; border:6px solid transparent; border-top-color:var(--mint)}\n.unitband{width:100%; max-width:280px; margin:26px auto 8px; border-radius:18px; background:linear-gradient(160deg, var(--hero-a), var(--hero-b)); color:#fff; padding:14px 18px; text-align:center; box-shadow:var(--shadow-md)}\n.unitband:first-child{margin-top:4px}\n.unitband b{display:block; font-family:var(--display); font-stretch:88%; font-size:15px; text-transform:uppercase; letter-spacing:.03em}\n.unitband span{font-size:12px; color:var(--hero-muted)}\n@media (prefers-reduced-motion: no-preference){\n  .pathnode.next .pnbtn{animation:dBounce 1.8s ease-in-out infinite}\n  .pntag{animation:dBounce 1.6s ease-in-out infinite}\n  .celebrate{animation:dPop .5s cubic-bezier(.34,1.56,.64,1) both}\n}\n@keyframes confettiFall{0%{transform:translateY(-16px) rotate(0deg); opacity:1}100%{transform:translateY(160px) rotate(420deg); opacity:0}}\n.confetti{position:relative}\n.confetti i{position:absolute; top:-10px; width:8px; height:14px; border-radius:2px; animation:confettiFall 1.05s ease-in forwards; pointer-events:none}\n@media (prefers-reduced-motion: reduce){ .confetti i{display:none} }\n</style>\n<script>\n/* installed (Home Screen) app: behave like a native app, no pinch zoom or page bounce */", "html.app body{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:pan-x pan-y}\nhtml.app input,html.app textarea{-webkit-user-select:text;user-select:text}\nhtml.app *{-webkit-tap-highlight-color:transparent}\n\n/* ---- tactile 3D press system (chunky, bouncy — reskin pass) ---- */\n@keyframes dPop{0%{transform:scale(.6);opacity:0}60%{transform:scale(1.08);opacity:1}100%{transform:scale(1);opacity:1}}\n@keyframes dBounce{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}\n.btn{box-shadow:0 5px 0 color-mix(in srgb, var(--amber) 55%, #000), 0 10px 20px color-mix(in srgb, var(--amber) 26%, transparent)}\n.btn:active{transform:translateY(4px); box-shadow:0 1px 0 color-mix(in srgb, var(--amber) 55%, #000)}\n.btn.alt{box-shadow:0 5px 0 color-mix(in srgb, var(--sky) 55%, #000), 0 10px 20px color-mix(in srgb, var(--sky) 28%, transparent)}\n.btn.alt:active{box-shadow:0 1px 0 color-mix(in srgb, var(--sky) 55%, #000)}\n.btn.mint{box-shadow:0 5px 0 color-mix(in srgb, var(--mint) 55%, #000)}\n.btn.mint:active{box-shadow:0 1px 0 color-mix(in srgb, var(--mint) 55%, #000)}\n.lrow,.pchip,.chord{transition:transform .1s ease, box-shadow .1s ease}\n.lrow:active,.pchip:active,.chord:active{transform:translateY(2px)}\n@media (hover:hover){ .lrow:hover,.pchip:hover,.chord:hover{border-color:color-mix(in srgb, var(--amber) 45%, var(--line))} }\n\n/* winding lesson path (Learn tab) */\n.pathwrap{display:flex; flex-direction:column; align-items:center; padding-top:4px; position:relative}\n.pathwrap::before{content:\"\"; position:absolute; left:50%; top:40px; bottom:44px; width:6px; margin-left:-3px;\n  background:repeating-linear-gradient(to bottom, color-mix(in srgb, var(--sky) 55%, var(--line)) 0 12px, transparent 12px 24px);\n  border-radius:3px; z-index:0; opacity:.55}\n.pathnode{display:flex; flex-direction:column; align-items:center; width:190px; max-width:72vw; text-align:center; position:relative; z-index:1; border:0; background:transparent; padding:0; margin-top:26px; color:inherit}\n.pathnode:first-of-type{margin-top:14px}\n.pnbtn{position:relative; width:72px; height:72px; border-radius:50%; display:grid; place-items:center; flex:none; color:#aab2cc; background:#2b3346; border:3px solid #3a4358;\n  box-shadow:0 8px 0 #141a27, 0 14px 20px rgba(0,0,0,.35), inset 0 2px 0 rgba(255,255,255,.12), inset 0 -4px 6px rgba(0,0,0,.22);\n  transition:transform .09s ease, box-shadow .09s ease; font-size:21px; font-weight:800}\n.pathnode:active .pnbtn{transform:translateY(7px); box-shadow:0 1px 0 #141a27, inset 0 2px 0 rgba(255,255,255,.1), inset 0 -2px 4px rgba(0,0,0,.18)}\n.pathnode.done .pnbtn{background:#10B981; color:#06301f; border-color:#0b8a60; box-shadow:0 8px 0 #0b7a56, 0 14px 20px rgba(16,185,129,.3), inset 0 2px 0 rgba(255,255,255,.4), inset 0 -4px 6px rgba(0,0,0,.14)}\n.pathnode.done:active .pnbtn{transform:translateY(7px); box-shadow:0 1px 0 #0b7a56, inset 0 2px 0 rgba(255,255,255,.28), inset 0 -2px 4px rgba(0,0,0,.14)}\n.pathnode.next .pnbtn{background:#F5B82E; color:#3a2600; border-color:#c6900f; box-shadow:0 8px 0 #c6900f, 0 0 0 8px rgba(245,184,46,.2), 0 0 34px 10px rgba(245,184,46,.5), inset 0 2px 0 rgba(255,255,255,.55), inset 0 -4px 6px rgba(0,0,0,.12)}\n.pathnode.next:active .pnbtn{transform:translateY(7px); box-shadow:0 1px 0 #c6900f, 0 0 0 8px rgba(245,184,46,.16), inset 0 2px 0 rgba(255,255,255,.32)}\n.pathnode.locked{opacity:.78}\n.pathnode.locked .pnbtn{background:#232732; color:#5c6474; border-color:#2e3442; box-shadow:0 5px 0 #15181f, inset 0 2px 0 rgba(255,255,255,.07), inset 0 -3px 5px rgba(0,0,0,.2)}\n.pathnode.locked:active .pnbtn{transform:translateY(4px); box-shadow:0 1px 0 #15181f, inset 0 2px 0 rgba(255,255,255,.05)}\n.pnbtn svg{width:26px; height:26px}\n.pnlabel{margin-top:6px}\n.pnlabel b{display:block; font-size:14px; font-weight:800; line-height:1.22; color:var(--text)}\n.pnlabel span{display:block; font-size:12px; color:var(--muted); margin-top:1px; line-height:1.3}\n.pntag{position:absolute; top:-15px; left:50%; transform:translateX(-50%); background:var(--surface); color:var(--mint); border:2px solid var(--mint); border-radius:10px; padding:4px 10px; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:.04em; white-space:nowrap; z-index:2}\n.pntag::after{content:\"\"; position:absolute; left:50%; bottom:-7px; width:0; height:0; margin-left:-6px; border:6px solid transparent; border-top-color:var(--mint)}\n.unitband{width:100%; max-width:280px; margin:0 auto 18px; border-radius:18px; background:linear-gradient(160deg, var(--hero-a), var(--hero-b)); color:#fff; padding:18px 18px; text-align:center; box-shadow:var(--shadow-md); position:sticky; top:env(safe-area-inset-top, 0px); z-index:5}\n.unitband:first-child{margin-top:0}\n.unitband b{display:block; font-family:var(--display); font-stretch:88%; font-size:15px; text-transform:uppercase; letter-spacing:.03em}\n.unitband span{font-size:12px; color:var(--hero-muted)}\n@media (prefers-reduced-motion: no-preference){\n  .pathnode.next .pnbtn{animation:dBounce 1.8s ease-in-out infinite}\n  .pntag{animation:dBounce 1.6s ease-in-out infinite}\n  .celebrate{animation:dPop .5s cubic-bezier(.34,1.56,.64,1) both}\n}\n@keyframes confettiFall{0%{transform:translateY(-16px) rotate(0deg); opacity:1}100%{transform:translateY(160px) rotate(420deg); opacity:0}}\n.confetti{position:relative}\n.confetti i{position:absolute; top:-10px; width:8px; height:14px; border-radius:2px; animation:confettiFall 1.05s ease-in forwards; pointer-events:none}\n@media (prefers-reduced-motion: reduce){ .confetti i{display:none} }\n\n\n/* ---- shared lesson-screen header (exit, progress, mastery badge) ---- */\n.lhead2{display:flex; align-items:center; gap:10px; padding-top:calc(2px + env(safe-area-inset-top, 0px))}\n.lxbtn{width:38px; height:38px; border-radius:50%; border:0; background:var(--surface2); color:var(--muted); font-size:15px; font-weight:800; display:grid; place-items:center; flex:none; cursor:pointer;\n  box-shadow:0 4px 0 color-mix(in srgb, var(--line) 200%, #000 15%), inset 0 1px 0 rgba(255,255,255,.4); transition:transform .08s ease, box-shadow .08s ease}\n.lxbtn:active{transform:translateY(3px); box-shadow:0 1px 0 color-mix(in srgb, var(--line) 200%, #000 15%)}\n.lprogwrap{flex:1; height:14px; border-radius:999px; background:var(--surface2); overflow:hidden; box-shadow:inset 0 1px 3px rgba(0,0,0,.18)}\n.lprogwrap i{display:block; height:100%; border-radius:999px; background:linear-gradient(90deg, var(--mint), color-mix(in srgb, var(--mint) 65%, var(--sky))); transition:width .3s cubic-bezier(.3,1,.4,1)}\n.lhud{display:flex; gap:6px; flex:none}\n.lxp{display:flex; align-items:center; gap:4px; font-size:12px; font-weight:800; background:var(--surface2); border-radius:999px; padding:5px 10px; color:var(--gold-text); white-space:nowrap}\n.leyebrow{font-size:12px; font-weight:700; color:var(--muted); text-transform:uppercase; letter-spacing:.03em; margin:10px 0 0; text-align:center}\n.btn.ghost{background:var(--surface); color:var(--text); border:1.5px solid var(--line); box-shadow:0 4px 0 color-mix(in srgb, var(--line) 160%, #000 10%); transition:transform .08s ease, box-shadow .08s ease}\n.btn.ghost:active{transform:translateY(3px); box-shadow:0 1px 0 color-mix(in srgb, var(--line) 160%, #000 10%)}\n.wk{transition:transform .05s ease, filter .05s ease}\n.wk:active{transform:translateY(5px); filter:brightness(.82)}\n.bk{transition:transform .05s ease, filter .05s ease}\n.bk:active{transform:translateY(3px); filter:brightness(1.35)}\n\n\n/* ---- solid safe-area band: keeps scrolled content from showing through the status bar ---- */\nhtml::before{content:\"\"; position:fixed; left:0; right:0; top:0; height:env(safe-area-inset-top, 0px); background:var(--bg); z-index:9999; pointer-events:none}\n\n/* ---- tighter, better-balanced lesson card ---- */\n.lcard{gap:11px; padding:18px 20px 20px}\n.lcard .jbub{padding:9px 14px 10px}\n.lcard .row{gap:8px; margin-top:1px}\n.lcard .kbd-scroll{margin-top:2px}\n</style>\n<script>\n/* installed (Home Screen) app: behave like a native app, no pinch zoom or page bounce */"], ["function pathOffset(i){var c=i%8;return [0,1,2,1,0,-1,-2,-1][c]*34}", "function pathOffset(i){return 0}"], ["function openLesson(id){\n  stopAll();KM={};S.lesson={id:id,step:0,tapped:[],ok:false,fb:'',fbc:'',tries:0,reveal:false,noteIdx:-1,complete:false};\n  S.view='lesson';render();\n}", "function streakXP(){\n  var n=Object.keys(S.mastered||{}).length;\n  return '<span class=\"lxp\" title=\"Lessons mastered\"><i>★</i>'+n+'</span>';\n}\nfunction lessonHeader(label,pct){\n  var h='<div class=\"lhead2\"><button class=\"lxbtn\" id=\"lx\" type=\"button\" aria-label=\"Exit lesson\">✕</button>';\n  h+='<div class=\"lprogwrap\" role=\"progressbar\" aria-valuenow=\"'+Math.round(pct)+'\" aria-valuemin=\"0\" aria-valuemax=\"100\"><i style=\"width:'+pct+'%\"></i></div>';\n  h+='<div class=\"lhud\">'+streakXP()+'</div></div>';\n  h+='<p class=\"leyebrow\">'+label+'</p>';\n  return h;\n}\nfunction openLesson(id){\n  stopAll();KM={};S.lesson={id:id,step:0,tapped:[],ok:false,fb:'',fbc:'',tries:0,reveal:false,noteIdx:-1,complete:false};\n  S.view='lesson';render();\n}"], ["var h='<div class=\"lhead\"><span class=\"eyebrow\">'+l.t+' · Step '+(si+1)+' of '+n+'</span><button class=\"x\" id=\"lx\" type=\"button\" aria-label=\"Back to lessons\">✕</button></div>';\n  h+='<div class=\"bar\" aria-hidden=\"true\"><i style=\"width:'+(si/n*100)+'%\"></i></div>';", "var h=lessonHeader(l.t+' · Step '+(si+1)+' of '+n, si/n*100);"], ["h+='<div class=\"card stack\">'+jbubble(st.text());", "h+='<div class=\"card stack lcard\">'+jbubble(st.text());"]];

async function patchedIndex(env, request) {
  const assetResp = await env.ASSETS.fetch(request);
  if (!assetResp.ok) return assetResp;
  let html = await assetResp.text();
  for (const [oldStr, newStr] of RESKIN_PATCHES) {
    if (html.indexOf(oldStr) !== -1) {
      html = html.split(oldStr).join(newStr);
    }
  }
  const headers = new Headers(assetResp.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'no-store, no-cache, must-revalidate, max-age=0');
  headers.delete('etag');
  headers.delete('last-modified');
  headers.delete('cf-cache-status');
  return new Response(html, { status: assetResp.status, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/config' && request.method === 'GET') return await apiConfig(env);
      if (p === '/api/start-trial' && request.method === 'POST') return await apiStartTrial(request, env);
      if (p === '/api/portal' && request.method === 'POST') return await apiPortal(request, env);
      if (p === '/api/chat' && request.method === 'POST') return await apiChat(request, env);
      if (p === '/api/feedback' && request.method === 'POST') return await apiFeedback(request, env);
      if (p === '/api/webhook' && request.method === 'POST') return await apiWebhook(request, env);
    } catch (err) {
      return json({ error: 'Server error. Please try again.' }, 500);
    }
    if ((p === '/' || p === '/index.html') && request.method === 'GET') {
      try { return await patchedIndex(env, request); } catch (e) { /* fall through to raw asset on any patch failure */ }
    }
    return env.ASSETS.fetch(request);
  },
};
