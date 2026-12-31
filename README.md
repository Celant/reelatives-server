# Reelatives server

The server behind the Reelatives family album app. It holds accounts, albums, members, groups and the uploaded files, and decides who may see what. It never processes photos or video: the phone does that before uploading.

The same code runs two ways:

- as a **Cloudflare Worker**, with D1 for the database and R2 for files;
- as an ordinary **Node process**, usually in Docker, with a SQLite file and a folder on disk.

The app is closed source; this server is open so that anyone can read what it does with a family's photos, or run their own. It is licensed under the GNU AGPL, version 3 (see `LICENSE`).

## What it does so far

| Area | State |
| --- | --- |
| Discovery (`/.well-known/reelatives`), version and API level | Done |
| First-run page that makes the first visitor the owner | Done |
| Sign-in with a device secret; passkeys for people who run albums | Done |
| Albums, children, house rules | Done |
| Invites: named or unnamed, single-use, a week long; new sign-in links | Done |
| Groups for sharing with part of the family, and keep-apart rules for who cannot see whom | Done |
| Resumable uploads and ranged downloads | Done |
| Photos and videos: timeline, who each one is shared with, delete | Done |
| Comments, reactions, push | Not started |

## Run it on Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Celant/reelatives-server)

Or from a clone:

```bash
npm install
npm run deploy                        # first run creates the database and bucket, then the tables
npx wrangler secret put ADMIN_TOKEN   # optional: see "If you are locked out"
```

The server is then at `https://reelatives.<your-subdomain>.workers.dev`. A brand-new `workers.dev` subdomain takes a few minutes before HTTPS works. R2 has to be switched on once in the Cloudflare dashboard before the first deploy.

## Run it with Docker

```bash
docker build -t reelatives-server .
docker run -d --name reelatives -p 8787:8787 -v reelatives-data:/data \
  -e PUBLIC_URL=https://photos.example.com reelatives-server
```

Everything it stores is in `/data`: `reelatives.db` and a `media` folder. Back up that volume.

Phones have to reach the server over HTTPS at the address in `PUBLIC_URL`. Putting it behind a reverse proxy or a tunnel that provides the certificate is up to you.

Without Docker: `npm install && npm run start:node`, with the same environment variables. It needs Node 22.13 or newer, because it uses the SQLite built into Node.

## Set it up

Open the server's address in a browser. Until the server has an owner, the page shows a QR code and a link. Scanning the code with the Reelatives app makes you the owner, and the app carries on to creating your album.

Whoever opens that page first becomes the owner, as with most self-hosted software, so do it straight after deploying.

### If you are locked out

Set `ADMIN_TOKEN` to a long random value, then ask for a new owner link:

```bash
curl -X POST https://<host>/api/admin/owner-link -H 'x-admin-token: <token>'
```

The link signs you back in as the existing owner. It works once and lasts a day.

## Reports, and deleting an account

Anyone in an album can report a photo or a comment, and hide a person from their own view. A reported comment goes to the album's parents. A reported photo goes to whoever runs the server, because the parents have already seen everything in their album; so does a comment said to be illegal. A report never says who sent it.

With `ADMIN_TOKEN` set, read and settle the reports sent to the server:

```sh
curl https://<host>/api/admin/reports -H 'x-admin-token: <token>'
curl https://<host>/api/admin/reports/<id>/file -H 'x-admin-token: <token>' -o reported
curl -X POST https://<host>/api/admin/reports/<id> -H 'x-admin-token: <token>' -H 'content-type: application/json' -d '{"action":"remove"}'
```

`action` is `remove` (take the photo or comment down), `dismiss`, or `close-album` (delete the whole album). Each report shows only the one photo or comment it is about.

People delete their own account in the app, or at `https://<host>/delete-account` with a passkey. They leave every album; what they wrote goes, and photos they added stay without their name. An album whose only parent deletes their account is deleted for everyone.

## Free and paid albums

This only matters on a server with `OPEN_SIGNUP` on. An album made by signing up is free, and holds a set number of photos and a set length of video (the settings below). The server never opens a file, so it takes the phone's word for what each one is; anything oversized is counted as more than one photo, or as longer than it says.

A paid album has no limit on either, only on its total size. Out of the box the server takes no payments. Whoever runs it records one with `ADMIN_TOKEN`:

```bash
curl https://<host>/api/admin/albums/<album id>/plan -H 'x-admin-token: <token>'
curl -X POST https://<host>/api/admin/albums/<album id>/plan -H 'x-admin-token: <token>' -H 'content-type: application/json' -d '{"days":365}'
curl -X POST https://<host>/api/admin/albums/<album id>/plan -H 'x-admin-token: <token>' -H 'content-type: application/json' -d '{"paidUntil":null}'
```

The first shows what the album holds. The second adds a year to whatever paid time is left. The third ends it. When paid time runs out the album goes back to the free limits and nothing is deleted.

### Taking payment through the app stores

With `PURCHASES=on` the app offers two things, and tells this server when either is bought:

- **A plan**, taken out by a parent: a subscription, by the month or by the year, that the store renews.
- **A year as a present**, from anyone in the album: paid once, never renewed, and added to whatever paid time the album has.

The app hands over only the store's reference for the purchase. The server asks Apple or Google what it really is, which album it was bought for and when it runs out, so it needs a key for each store it takes payment through:

- **Apple:** in App Store Connect, Users and Access, Integrations, In-App Purchase, generate a key. Set `APPLE_IAP_ISSUER` (the issuer ID), `APPLE_IAP_KEY_ID`, and `APPLE_IAP_KEY` (the contents of the `.p8` file).
- **Google:** a service account with access to the app's orders and subscriptions in Play Console. Set `GOOGLE_PLAY_KEY` to the contents of its JSON key file.

On Cloudflare, set the keys as secrets. The three products must exist in both stores under the same IDs (`plan_monthly`, `plan_yearly` and `gift_year` unless changed below); on Apple the two plans share one subscription group, and the present is a non-renewing subscription or a consumable.

The server is not told by the stores when a plan renews. It asks instead: when a parent opens an album whose plan looks to have run out, and every hour for any plan about to. Parents get a notification a month before paid time that will not renew runs out, and on the day.

`PURCHASES=test` swaps the stores for a pretend one that believes the app, for development and for `test/purchases.test.mjs`. Never set it on a server with real albums.

## Checking phones before sign-up

On a server anyone can sign up on, `DEVICE_CHECK` asks each phone to prove it is the published app on a real phone before it may start an account. The phone gets a statement from Apple (App Attest) or Google (Play Integrity) about a one-time value from this server, and sends it with the sign-up. It is asked for once, and nothing about the phone is kept. Joining by invite is never checked.

- `optional`: a proof is checked when one is sent and the result is written to the log (`device check: ios passed`), but nobody is turned away. Use this until everyone has a build of the app that sends one and the log shows real phones passing.
- `required`: no proof, no account. Phones that cannot be checked (an Android phone without Google Play, a build of the app you compiled yourself) cannot sign up.

iPhones need nothing set up here: the check is tied to `APPLE_APP_ID`. For Android, link a Google Cloud project to the app in Play Console (Test and release, App integrity), switch on the Play Integrity API in that project, and give a service account in it the "Service Account User" and "Service Usage Consumer" roles. Set `GOOGLE_CLOUD_PROJECT_NUMBER` to the project's number and `GOOGLE_PLAY_KEY` to the service account's JSON key. Until both are set, Android phones send no proof.

## Settings

Environment variables for Node and Docker; `vars` in `wrangler.jsonc` on Cloudflare. All are optional.

| Name | Default | Meaning |
| --- | --- | --- |
| `SERVER_NAME` | `Reelatives` | Shown in invites and in the name of each passkey, so someone with passkeys for two servers can tell them apart. |
| `PUBLIC_URL` | taken from each request | The server's address as phones reach it. Set it when the server is behind a proxy. Invite links and passkeys depend on it being right. |
| `OPEN_SIGNUP` | `false` | `true` lets anyone create an account and an album. Leave off for a family's own server. |
| `ADMIN_TOKEN` | none | Enables the owner-link command above, reading the reports sent to the server, and making an album a paid one. On Cloudflare, set it as a secret. |
| `LINK_HOST` | the published app's link host | Host of the invite link page and the passkey domain. It has to match the host built into the app, so leave it alone unless you build the app yourself. |
| `PUSH_URL` | Expo's push service | Where notifications are handed over for delivery to phones. They say only that there is something new and the album's name. Set to `off` to send none. |
| `FREE_PHOTOS` | `10000` when `OPEN_SIGNUP` is on, otherwise no limit | How many photos a free album made by sign-up may hold. When it has them, adding photos stops and nothing is deleted. Albums made by the server's owner are never limited. |
| `FREE_VIDEO_MINUTES` | `120` when `OPEN_SIGNUP` is on, otherwise no limit | How much video a free album may hold. Counted apart from photos: when it is used up, adding video stops and photos carry on. The last video may run over. |
| `PAID_BYTES` | 100 GB when `OPEN_SIGNUP` is on, otherwise no limit | The most a paid album may hold, in bytes. A paid album has no limit on photos or video other than this. |
| `ALBUM_BYTES` | no limit | An extra ceiling on a free album, in bytes, if you want one. |
| `SIGNUPS_PER_ADDRESS` | `10` | How many accounts one network address may start in a day. Counted only where the platform reports the address (Cloudflare). |
| `SIGNUPS_PER_DAY` | `300` | How many accounts the whole server accepts in a day. A fuse against a flood. |
| `DEVICE_CHECK` | off | `optional` or `required`: phones prove they are the published app before signing up, as described above. |
| `GOOGLE_CLOUD_PROJECT_NUMBER` | none | The number of the Google Cloud project linked to the app in Play Console. Needed to check Android phones. |
| `PURCHASES` | off | `on` takes payment for albums through the app stores, as described above. |
| `APPLE_IAP_ISSUER`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_KEY` | none | An App Store Connect in-app purchase key. Without it, purchases made on iPhone are turned away. |
| `GOOGLE_PLAY_KEY` | none | The JSON key of a Google service account. Used to read the app's purchases and to check Android phones, whichever of the two is switched on. |
| `PLAN_MONTHLY_PRODUCT`, `PLAN_YEARLY_PRODUCT`, `GIFT_PRODUCT` | `plan_monthly`, `plan_yearly`, `gift_year` | The product IDs as created in the stores. |
| `REPORT_WEBHOOK` | none | A chat or notification webhook that is sent `{"text": "..."}` when a report arrives for the server. It says only that one is waiting. |
| `TERMS_URL`, `PRIVACY_URL` | none | Shown to someone before they sign up. |
| `APPLE_APP_ID`, `ANDROID_PACKAGE`, `ANDROID_CERT_SHA256`, `PASSKEY_EXTRA_ORIGINS` | the published app's values | Identity of the app, served in the files iOS and Android read to open invite links in the app. Only the link host's own server needs them. Never put the Android debug key's fingerprint here, because that key is public. |
| `APP_STORE_URL`, `PLAY_STORE_URL` | none | Store pages the invite link page sends people to. Only the link host's own server needs them. |
| `DATA_DIR`, `PORT` | `./data`, `8787` | Node and Docker only. |

## How it is put together

`src/platform.ts` defines the three things the server needs from wherever it runs: a database, file storage and its settings. The routes only use those interfaces.

| File | What it is |
| --- | --- |
| `src/app.ts` | Builds the request handler from a platform. Public routes first, then the sign-in check, then the rest. |
| `src/cloudflare.ts`, `src/adapters/d1.ts`, `src/adapters/r2.ts` | The Worker entry and its adapters. |
| `src/node.ts`, `src/adapters/sqlite.ts`, `src/adapters/disk.ts` | The Node entry and its adapters. |
| `src/auth.ts` | Device secrets, invites, joining. |
| `src/albums.ts` | Albums, children, groups, members, and who may see whom. |
| `src/device.ts` | The device check: Apple's App Attest and Google's Play Integrity. |
| `src/passkeys.ts` | Passkeys on a domain shared by every server. The comment at the top explains the design. |
| `src/uploads.ts` | Uploads in parts, and downloads. |
| `src/pages.ts` | Discovery, the first-run page, the invite link page and the app-link files. |
| `migrations/` | The schema. Wrangler applies it on Cloudflare; the Node entry applies it on start. |

To run the server somewhere else, implement `Db` and `Storage` and write an entry file like `src/node.ts`.

Uploads go through the server in 8 MB parts. The app does not assume that: it sends each part to the address the server gives it, so a storage adapter that accepts uploads directly could hand out signed addresses instead without an app update.

## Develop

```bash
npm install
echo 'ADMIN_TOKEN=dev-admin-token' > .dev.vars
npm run db:local     # creates the local D1 database
npm run dev          # the Worker, at http://localhost:8787
npm test             # in another terminal: 71 end-to-end checks
```

`npm test` drives a running server through the whole flow: owner set-up, an album with children and groups, named and unnamed invites, who can see whom, an interrupted upload, and a software passkey. `node test/device.test.mjs` checks the device check against Apple's published example and needs no server. `node test/open.test.mjs <url>` checks a server that anyone may sign up on; the file says how to start one. Point `npm test` at any server with `node test/e2e.test.mjs <url> <admin-token>`. It passes against the Worker, the Node process and the Docker image.

`npm run typecheck` checks the shared code twice, once against each runtime's types.

To read CPU time per request on Cloudflare, run `npx wrangler tail reelatives --format json` while making requests and look at `cpuTime`. The Workers Free limit is 10 ms. Measured on the earlier prototype: most routes 1 to 3 ms, verifying a passkey about 6 ms, an 8 MB upload part 1 to 2 ms.
