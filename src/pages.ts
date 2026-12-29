import type { Hono } from 'hono';
import qrcode from 'qrcode-generator';

import { mintOwnerLink, ownerExists } from './auth';
import type { Platform } from './platform';
import { type AppEnv, inviteLink } from './util';

export const API_LEVEL = 1;
export const SERVER_VERSION = '0.1.0';

const PAGE_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f5f1; --card: #ffffff; --ink: #1d1c1a; --muted: #6a675f; --accent: #2f6f5e; --line: #e2dfd6; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161614; --card: #21201d; --ink: #f1efe9; --muted: #a8a49a; --accent: #7cc5ae; --line: #33312c; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--ink); font: 17px/1.5 system-ui, -apple-system, sans-serif; }
  main { width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 28px 24px; }
  h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.25; }
  h2 { margin: 24px 0 8px; font-size: 17px; }
  p { margin: 0 0 16px; color: var(--muted); }
  p:last-child { margin-bottom: 0; }
  a.button { display: block; text-align: center; padding: 14px 16px; border-radius: 12px; font-weight: 600; text-decoration: none; margin-top: 12px; }
  a.primary { background: var(--accent); color: var(--card); }
  a.secondary { border: 1px solid var(--line); color: var(--ink); }
  .qr { display: block; width: 220px; max-width: 100%; margin: 8px auto 16px; background: #fff; border-radius: 12px; padding: 8px; }
  .qr svg { display: block; width: 100%; height: auto; }
  ul { margin: 0 0 16px; padding-left: 20px; color: var(--muted); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

/**
 * The invite link page. It is one static document for every invite on every server: the server
 * address and invite token live after the # in the URL, which the browser never sends here.
 * The page asks the album's own server who the invite is from.
 *
 * It also remembers the invite in this browser. Someone who has to install the app first can then
 * collect it from inside the app (see the pick-up page), without finding the message again.
 */
function joinPage(p: Platform): string {
  const settings = JSON.stringify({ appStore: p.config.appStoreUrl, playStore: p.config.playStoreUrl });
  return page(
    'Reelatives invite',
    `  <h1 id="title">Opening your invite…</h1>
  <p id="detail"></p>
  <a class="button primary" id="store" href="#" hidden>Get the app</a>
  <a class="button secondary" id="open" href="#" hidden>Open in Reelatives</a>
<script>
(function () {
  var settings = ${settings};
  var title = document.getElementById('title');
  var detail = document.getElementById('detail');
  var open = document.getElementById('open');
  var store = document.getElementById('store');
  var fragment = location.hash.slice(1);
  var cut = fragment.lastIndexOf('/');
  if (cut < 1 || cut === fragment.length - 1) {
    title.textContent = 'This invite link is incomplete';
    detail.textContent = 'Ask the person who invited you to send it again.';
    return;
  }
  var address = fragment.slice(0, cut);
  var token = fragment.slice(cut + 1);
  var server = /^https?:\\/\\//.test(address) ? address : 'https://' + address;

  try { localStorage.setItem('reelatives.invite', JSON.stringify({ fragment: fragment, at: Date.now() })); } catch (e) {}
  // Also as a cookie: the app's sign-in sheet shares the browser's cookies but not always its storage.
  document.cookie = 'reelatives_invite=' + encodeURIComponent(fragment) + '; Max-Age=604800; Path=/pickup; Secure; SameSite=Lax';

  var agent = navigator.userAgent;
  var android = /Android/.test(agent);
  var phone = android || /iPhone|iPad|iPod/.test(agent);
  // On Android the store passes this on to the app when it first opens, so the invite survives the install.
  var storeUrl = android
    ? settings.playStore && settings.playStore + (settings.playStore.indexOf('?') < 0 ? '?' : '&') + 'referrer=' + encodeURIComponent('invite=' + encodeURIComponent(fragment))
    : settings.appStore;

  title.textContent = 'You have been invited to a family album';
  if (phone) {
    detail.textContent = 'The album opens in the Reelatives app.';
    open.href = 'reelatives://join#' + fragment;
    open.hidden = false;
    if (storeUrl) { store.href = storeUrl; store.hidden = false; } else { open.className = 'button primary'; }
  } else {
    detail.textContent = 'Open this link on your phone to join.';
  }

  fetch(server + '/api/invites/' + encodeURIComponent(token))
    .then(function (res) { return res.json().then(function (body) { return { ok: res.ok, body: body }; }); })
    .then(function (result) {
      if (!result.ok) {
        title.textContent = 'This invite can no longer be used';
        detail.textContent = result.body.error || 'Ask for a new one.';
        open.hidden = store.hidden = true;
        try { localStorage.removeItem('reelatives.invite'); } catch (e) {}
        document.cookie = 'reelatives_invite=; Max-Age=0; Path=/pickup; Secure; SameSite=Lax';
      } else if (result.body.kind === 'owner') {
        title.textContent = 'Finish setting up your server';
      } else if (result.body.invitedBy && result.body.albumName) {
        title.textContent = result.body.invitedBy + ' invited you to the ' + result.body.albumName + ' album';
      }
    })
    .catch(function () { /* The album's server could not be reached from here; the app will try again. */ });
})();
</script>`,
  );
}

/**
 * Opened by the app, inside the system's sign-in browser sheet, which shares this browser's
 * storage. Hands the remembered invite to the app through its own link scheme and forgets it.
 * An empty hand-over tells the app there was nothing to collect.
 */
const PICKUP_PAGE = page(
  'Reelatives',
  `  <h1>Looking for your invite…</h1>
  <p>You can close this page.</p>
<script>
(function () {
  var fragment = '';
  try {
    var saved = JSON.parse(localStorage.getItem('reelatives.invite') || 'null');
    if (saved && saved.fragment && Date.now() - saved.at < 7 * 24 * 60 * 60 * 1000) fragment = saved.fragment;
    localStorage.removeItem('reelatives.invite');
  } catch (e) {}
  if (!fragment) {
    var cookie = /(?:^|; )reelatives_invite=([^;]*)/.exec(document.cookie);
    if (cookie) fragment = decodeURIComponent(cookie[1]);
  }
  document.cookie = 'reelatives_invite=; Max-Age=0; Path=/pickup; Secure; SameSite=Lax';
  location.replace('reelatives://join#' + fragment);
})();
</script>`,
);

function qrSvg(text: string): string {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  return code.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

/**
 * Lets someone delete their account without the app, which the app stores require. They sign in
 * with a passkey, are told what will go, and confirm. A passkey only works on the app's link
 * host, so on any other server this page points people to the app instead. People who joined by
 * invite have no passkey, and delete their account in the app.
 */
function deletePage(p: Platform): string {
  return page(
    'Delete your Reelatives account',
    `  <h1>Delete your Reelatives account</h1>
  <h2>How to delete it</h2>
  <ul>
    <li>In the Reelatives app: open Settings, then tap Delete my account.</li>
    <li>Or here, if you have a passkey: sign in below, then confirm.</li>
  </ul>
  <p id="say">Sign in with your passkey to see what will be deleted.</p>
  <ul id="list" hidden></ul>
  <a class="button primary" id="go" href="#">Sign in with a passkey</a>
  <h2>What is deleted</h2>
  <ul>
    <li>Your account, your name, your sign-ins and passkeys.</li>
    <li>Your comments, your hearts, and the record of what you have seen.</li>
    <li>Any album you are the only parent of, with every photo, video and comment in it.</li>
  </ul>
  <h2>What is kept</h2>
  <ul>
    <li>Photos and videos you added to someone else’s album stay there, without your name. Delete them first if you want them gone.</li>
    <li>Deleted files are removed from storage within 30 days. Nothing else is kept.</li>
  </ul>
<script>
(function () {
  var rpId = ${JSON.stringify(p.config.linkHost.split(':')[0])};
  var say = document.getElementById('say'), go = document.getElementById('go'), list = document.getElementById('list');
  var secret = null;
  var b64 = function (buf) { var s = ''; new Uint8Array(buf).forEach(function (b) { s += String.fromCharCode(b); }); return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); };
  var bytes = function (text) { var bin = atob(text.replace(/-/g, '+').replace(/_/g, '/')); var out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
  var call = function (path, method, body) {
    var headers = body ? { 'content-type': 'application/json' } : {};
    if (secret) headers.authorization = 'Bearer ' + secret;
    return fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined }).then(function (res) {
      return res.json().then(function (json) { if (!res.ok) throw new Error(json.error || 'Something went wrong.'); return json; });
    });
  };
  var fail = function (error) { say.textContent = error && error.name === 'NotAllowedError' ? 'That was cancelled. Try again when you are ready.' : (error && error.message) || 'Something went wrong.'; };
  if (location.hostname !== rpId || !window.PublicKeyCredential) {
    say.textContent = 'To delete your account, open the app, then Settings, then Delete my account.';
    go.hidden = true;
    return;
  }
  var signIn = function () {
    return call('/api/passkeys/login/options', 'POST', {}).then(function (options) {
      return crypto.subtle.digest('SHA-256', new TextEncoder().encode(location.origin + '\\n' + options.nonce)).then(function (challenge) {
        return navigator.credentials.get({ publicKey: {
          challenge: challenge, rpId: options.publicKey.rpId, userVerification: 'required',
          allowCredentials: options.publicKey.allowCredentials.map(function (c) { return { type: 'public-key', id: bytes(c.id) }; })
        } });
      }).then(function (cred) {
        var r = cred.response;
        return call('/api/passkeys/login/verify', 'POST', { challengeId: options.challengeId, deviceName: 'Web page', response: {
          id: cred.id, rawId: b64(cred.rawId), type: cred.type, clientExtensionResults: {},
          response: { clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData), signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : undefined }
        } });
      });
    }).then(function (session) {
      secret = session.secret;
      return call('/api/account', 'GET');
    }).then(function (account) {
      if (!account.canDelete) { say.textContent = 'You run this server, so this account can’t be deleted here.'; go.hidden = true; return; }
      say.textContent = 'This can’t be undone.';
      list.hidden = false;
      account.albums.forEach(function (album) {
        var item = document.createElement('li');
        item.textContent = album.deletesAlbum ? album.name + ' is deleted for everyone: ' + album.media + ' photos and videos, ' + album.people + ' people.' : 'You leave ' + album.name + '. Your comments are deleted. Photos you added stay.';
        list.appendChild(item);
      });
      go.textContent = 'Delete my account';
      go.style.background = '#b3372b';
    });
  };
  go.addEventListener('click', function (event) {
    event.preventDefault();
    if (!secret) return void signIn().catch(fail);
    if (!confirm('Delete your account? This can’t be undone.')) return;
    call('/api/account', 'DELETE').then(function () {
      say.textContent = 'Your account has been deleted.';
      list.hidden = true; go.hidden = true;
    }).catch(fail);
  });
})();
</script>`,
  );
}

export function pageRoutes(app: Hono<AppEnv>, p: Platform) {
  /** What the app reads to learn what it is talking to, before anyone signs in. */
  app.get('/.well-known/reelatives', (c) => {
    c.header('access-control-allow-origin', '*');
    c.header('cache-control', 'public, max-age=60');
    return c.json({
      product: 'reelatives',
      name: p.config.serverName,
      version: SERVER_VERSION,
      apiLevel: API_LEVEL,
      linkHost: p.config.linkHost,
      openSignup: p.config.openSignup,
      // What a free album holds. Null where there is no limit, which is every family's own server.
      free: p.config.openSignup ? { photos: p.config.freePhotos, videoMinutes: p.config.freeVideoMs === null ? null : p.config.freeVideoMs / 60_000 } : null,
      albumBytes: p.config.albumBytes,
      // Set when a phone should prove it is the published app before signing up, with what an Android phone needs to do that.
      deviceCheck: p.config.deviceCheck ? { required: p.config.deviceCheck.mode !== 'optional', androidProject: p.config.deviceCheck.google?.project ?? null } : null,
      // The products an album can be paid for with, as the app stores know them. Null where no payment is taken.
      // `stores` is where payment can be checked from here, so the app offers it only on phones that use one of them.
      purchases: p.config.purchases
        ? {
            monthly: p.config.purchases.monthly,
            yearly: p.config.purchases.yearly,
            gift: p.config.purchases.gift,
            stores: [...(p.config.purchases.apple ? ['apple'] : []), ...(p.config.purchases.google ? ['google'] : []), ...(p.config.purchases.test ? ['test'] : [])],
          }
        : null,
      termsUrl: p.config.termsUrl || null,
      privacyUrl: p.config.privacyUrl || null,
    });
  });

  /** Tells iOS which app may open links on this host and use passkeys for it. */
  app.get('/.well-known/apple-app-site-association', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json({
      applinks: { details: [{ appIDs: [p.config.appleAppId], components: [{ '/': '/join', comment: 'Invite links' }] }] },
      webcredentials: { apps: [p.config.appleAppId] },
    });
  });

  /** The Android equivalent. Empty until a signing certificate fingerprint is configured. */
  app.get('/.well-known/assetlinks.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    const fingerprints = p.config.androidCertSha256;
    return c.json(
      fingerprints.length
        ? [
            {
              relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
              target: { namespace: 'android_app', package_name: p.config.androidPackage, sha256_cert_fingerprints: fingerprints },
            },
          ]
        : [],
    );
  });

  app.get('/join', (c) => c.body(joinPage(p), 200, { ...PAGE_HEADERS, 'cache-control': 'public, max-age=300' }));
  app.get('/pickup', (c) => c.body(PICKUP_PAGE, 200, { ...PAGE_HEADERS, 'cache-control': 'no-store' }));
  app.get('/delete-account', (c) => c.body(deletePage(p), 200, { ...PAGE_HEADERS, 'cache-control': 'no-store' }));

  /**
   * The server's front page. Until someone has claimed the server it shows the link that makes
   * them its owner: whoever opens the address first sets it up, as with most self-hosted software.
   * Each visit replaces the previous unused link.
   */
  app.get('/', async (c) => {
    const name = escapeHtml(p.config.serverName);
    if (await ownerExists(p)) {
      return c.body(page(p.config.serverName, `  <h1>${name}</h1>\n  <p>This is a Reelatives server. Open the Reelatives app to see your album.</p>`), 200, {
        ...PAGE_HEADERS,
        'cache-control': 'no-store',
      });
    }
    const link = inviteLink(p, c, await mintOwnerLink(p));
    return c.body(
      page(
        `${p.config.serverName}: set up`,
        `  <h1>Your server is ready</h1>
  <p>Scan this with the Reelatives app, or with your phone's camera, to become its owner.</p>
  <div class="qr">${qrSvg(link)}</div>
  <a class="button primary" href="${escapeHtml(link)}">Open in Reelatives</a>`,
      ),
      200,
      { ...PAGE_HEADERS, 'cache-control': 'no-store' },
    );
  });
}
