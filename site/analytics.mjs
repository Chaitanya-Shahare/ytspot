// Visit counting for these web pages. The same file is in all five product kits, so change it in each.
// It is about 40 lines of our own code that posts to PostHog's public capture address. None of PostHog's own code is loaded, so there is no
// autocapture, no session recording, and nothing that could write a cookie or browser storage.
// Settings are in analytics.json, kept apart from the product config because some apps bundle that. Nothing here goes into an app.
import { readFileSync } from 'node:fs';

export const settings = JSON.parse(readFileSync(new URL('./analytics.json', import.meta.url), 'utf8'));
// Tests can point events at a local stand-in: ANALYTICS_TEST_TO=http://127.0.0.1:9999/ node site/build.mjs
// Those builds count on any address and mark every event test: true. Never publish one.
const testTo = process.env.ANALYTICS_TEST_TO;
if (testTo && process.argv.includes('--publish')) throw new Error('ANALYTICS_TEST_TO is for tests, not for --publish.');
const to = testTo ?? `${settings.posthog.host}/i/v0/e/`;
export const origin = settings.posthog.key ? new URL(to).origin : '';
if (settings.googleMeasurementId) console.log('googleMeasurementId is set, but these pages do not load Google Analytics. It needs a consent banner first: see docs/seo.md.');

function client(c) {
  const n = navigator, ua = n.userAgent;
  const off = n.doNotTrack === '1' || window.doNotTrack === '1' || n.globalPrivacyControl === true
    || (!c.test && (location.hostname !== c.host || /bot|crawl|spider|headless|lighthouse/i.test(ua)));
  // Random ids that live only in this page's memory. A new page load is a new id. PostHog wants a time-ordered one (UUID version 7) for sessions.
  const hex = (Date.now().toString(16).padStart(12, '0') + '7' + [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, '0')).join('')).slice(0, 32);
  const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), 'a' + hex.slice(17, 20), hex.slice(20)].join('-');
  const tags = [...new URLSearchParams(location.search)].filter(([k]) => /^utm_(source|medium|campaign|content|term)$/.test(k));
  let from = '';
  try { from = new URL(document.referrer).origin; } catch { /* opened directly */ }
  const base = {
    product: c.product, $process_person_profile: false, $session_id: id, $host: location.host, $pathname: location.pathname,
    $current_url: location.origin + location.pathname + (tags.length ? '?' + new URLSearchParams(tags) : ''),
    $referrer: from || '$direct', $referring_domain: from ? new URL(from).host : '$direct',
    $device_type: /iPad|Tablet/.test(ua) || (/Macintosh/.test(ua) && n.maxTouchPoints > 1) ? 'Tablet' : /Mobi|iPhone|Android/.test(ua) ? 'Mobile' : 'Desktop',
    ...Object.fromEntries(tags), ...(c.test ? { test: true } : {}),
  };
  const send = (event, more) => {
    if (off || n.onLine === false) return;
    fetch(c.to, { method: 'POST', body: JSON.stringify({ api_key: c.key, event, distinct_id: id, properties: { ...base, ...more } }), keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer' }).catch(() => {});
  };
  window.siteEvent = send;
  if (document.prerendering) document.addEventListener('prerenderingchange', () => send('$pageview'), { once: true });
  else send('$pageview');
  // Buttons and forms marked data-track="event_name". Only the name is sent, never what was typed.
  for (const type of ['click', 'submit']) document.addEventListener(type, (e) => {
    const el = e.target.closest?.('[data-track]');
    if (el && (el.tagName === 'FORM') === (type === 'submit')) send(el.dataset.track);
  });
}

/** The script for every page, or '' when no key is set. */
export const script = (product) => (settings.posthog.key
  ? `(${client.toString().replace(/^\s*\/\/.*\n/gm, '').replace(/\n\s*/g, '\n')})(${JSON.stringify({ key: settings.posthog.key, to, product, host: settings.host, test: Boolean(testTo) })});`
  : '');

/** The privacy page's words. Keep them matched to what client() sends. */
export const privacy = (name, clicks) => (settings.posthog.key
  ? `<p>These ${name} pages count visits with PostHog (PostHog, Inc.), on its servers in the United States. We use the counts only to see how many people visit and what they click.</p>
<ul>
<li><strong>What is sent:</strong> the page you opened, the website you came from, any campaign tag in the link, and whether you’re on a phone, tablet or computer. Also ${clicks}. Never anything you type.</li>
<li><strong>Your IP address:</strong> PostHog receives it, as with any web request, uses it to work out your approximate location, and may keep it with the visit.</li>
<li><strong>Not used for this:</strong> cookies, browser storage and screen recordings. Each page you open gets a new random number, so we can’t recognize you when you come back.</li>
<li><strong>To opt out:</strong> turn on Do Not Track or Global Privacy Control in your browser, and these pages send PostHog nothing. A content blocker works too.</li>
</ul>
<p>PostHog explains how it handles data in <a href="https://posthog.com/privacy">its privacy policy</a>. The home page of chaitanyashahare.com is separate: it also uses PostHog, with cookies.</p>`
  : `<p>These ${name} pages set no cookies and have no analytics. The home page of chaitanyashahare.com uses PostHog.</p>`);
