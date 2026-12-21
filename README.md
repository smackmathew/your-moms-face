# Sir Hippo

The storefront for Sir Hippo apparel, at [sirhippo.com](https://sirhippo.com). Products come from your **Printify** shop, customers
pay through **Stripe Checkout**, and each paid order is placed at Printify automatically, which
prints and ships it.

## How it works

```
Printify shop ──products──▶ /api/products ──▶ storefront (React)
                                                  │ cart
                                                  ▼
                           /api/checkout ──▶ Stripe Checkout (card, address, shipping)
                                                  │ paid
                                                  ▼
Printify order ◀──────── /api/stripe-webhook
```

- **Frontend** (`frontend/`): React + TypeScript (Vite), served by Firebase Hosting. Product
  pages with color and size pickers, a cart kept in the browser, and a thank-you page.
- **Cloud Functions** (`functions/`, TypeScript):
  - `products` reads your Printify catalog (cached for 5 minutes) and hides disabled variants.
  - `checkout` re-prices the cart from Printify, so the browser never sets a price, then opens a
    Stripe Checkout page that collects the shipping address and adds a flat shipping charge.
  - `stripeWebhook` runs when Stripe confirms payment. It places the order at Printify, using the
    Stripe checkout ID as Printify's `external_id`. Firestore records each checkout so a repeated
    webhook can't place an order twice.
- Your Printify token and Stripe keys stay in Cloud Functions secrets. The browser never sees them.

## Putting it online

You need Node.js 22, the Firebase CLI (`npm i -g firebase-tools`), and a Firebase project on the
**Blaze** plan (Cloud Functions need it; a small shop should stay inside the free allowance).

1. **Printify**
   - In Printify, go to **My stores → Add a new store**, choose **API**, and click **Connect**.
     Orders from this site land in that store.
   - In that store's settings, set **Order approval** to **Manual** while you test. New stores
     approve orders on their own after 24 hours and send them to print.
   - Design your products in that store and click **Publish** on the ones to sell. Only published
     products appear on the site (see [Publishing products](#publishing-products)).
   - Create a token under **My Profile → Connections** with the `shops.read`, `products.read`,
     `products.write` and `orders.write` scopes. Printify shows it once, and it expires after a year.
   - Find your shop ID:
     `curl -H "Authorization: Bearer YOUR_TOKEN" https://api.printify.com/v1/shops.json`
2. **Stripe**: from the Stripe dashboard, copy your secret key (start with the test-mode key).
3. **Firebase**
   ```sh
   firebase login
   firebase use --add                          # pick your project
   firebase functions:secrets:set PRINTIFY_API_TOKEN
   firebase functions:secrets:set STRIPE_SECRET_KEY
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET   # enter "placeholder" for now
   npm --prefix functions install && npm --prefix frontend install
   firebase deploy
   ```
4. **Stripe webhook**: in Stripe, go to **Developers → Webhooks → Add endpoint**.
   - URL: `https://YOUR-SITE/api/stripe-webhook`
   - Events: `checkout.session.completed` and `checkout.session.async_payment_succeeded`

   Copy its signing secret (`whsec_…`), then set it and redeploy the functions:
   ```sh
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
   firebase deploy --only functions
   ```
5. **Test an order** with Stripe's test card `4242 4242 4242 4242`. With manual approval on,
   the order waits in Printify for you. Check it, then cancel it or approve it yourself.
   Once you're happy, either switch the store's order approval back to automatic, or set
   `AUTO_SEND_TO_PRODUCTION=true` in `functions/.env` and redeploy so paid orders go straight
   to print. Switch to your live Stripe key when you're ready to sell.

The custom domain (sirhippo.com) is set up in Firebase console → Hosting → Add custom domain, with the DNS records it lists added at the domain registrar (Bluehost).

## Deploying

Every push to `main` deploys the site, the functions and the Firestore rules from GitHub
(`.github/workflows/deploy.yml`), after the functions' tests pass. No computer needs a copy of
the code. To redeploy without a change, open the repo's **Actions** tab, pick **Deploy**, and
click **Run workflow**.

It deploys as a Google service account whose JSON key is stored in the repository secret
`FIREBASE_SERVICE_ACCOUNT`. One-time setup:

1. In the [Google Cloud console](https://console.cloud.google.com/iam-admin/serviceaccounts?project=your-moms-face),
   create a service account (for example `github-deploy`) with these roles: Firebase Hosting
   Admin, Cloud Functions Admin, Cloud Scheduler Admin, Firebase Rules Admin, Secret Manager
   Viewer, Service Account User and Service Usage Consumer. The project also needs the
   [Cloud Scheduler API](https://console.cloud.google.com/apis/library/cloudscheduler.googleapis.com?project=your-moms-face)
   turned on.
2. On the account's **Keys** tab, add a JSON key. It downloads as a file.
3. In GitHub, go to **Settings → Secrets and variables → Actions → New repository secret**,
   name it `FIREBASE_SERVICE_ACCOUNT`, and paste the whole file's contents. Then delete the file.

Secrets the site uses (Printify token, Stripe keys) stay in Firebase and are changed with
`firebase functions:secrets:set`, as in [Putting it online](#putting-it-online); after changing
one, run the Deploy workflow so the functions pick it up.

## Publishing products

The site shows only products that are published in the Printify store. In an API store, clicking
**Publish** in Printify only locks the product until the store confirms it, and Printify unlocks it
as unpublished if nothing confirms within an hour. The `confirmPublishing` function checks every
5 minutes and confirms each product waiting to publish, so a product shows on the site within about
10 minutes of clicking Publish. To take one off the site, delete it from the Printify store.

## Security

The store follows the Universal AI Security & Reliability Policy (v2) in
`smackmathew/ai-security-policy`.

- **Secrets** (Printify token, Stripe keys) live only in Firebase Secret Manager; `functions/.env`
  holds non-secret settings. Nothing secret is in the code, the browser bundle or git history.
- **Database:** `firestore.rules` denies all browser access; only the Cloud Functions read and
  write. They keep `checkouts` (carts waiting for payment, no personal data) and `rate_limits`.
- **Payments:** prices come from Printify on the server, never from the browser. Orders are placed
  only from Stripe webhooks whose signature checks out, and once per checkout.
- **Rate limit:** each visitor can start 10 checkouts per 10 minutes (HTTP 429 after that),
  counted by a hash of their IP address. If the count can't be kept, checkout refuses.
- **Spend cap:** no function scales past 10 instances.
- **Headers:** `firebase.json` sets a Content Security Policy, `nosniff`, `X-Frame-Options`,
  a referrer policy and a permissions policy; Firebase adds HSTS. A new third-party image, font
  or script host must be added to the Content Security Policy before the site can use it.
- **Logs** record error types and messages only, never request bodies or payloads.
- **Dependencies:** run `npm audit` in `functions/` and `frontend/`; both report 0 vulnerabilities
  as of the last check.

## Settings (`functions/.env`)

| Setting | What it does |
| --- | --- |
| `PRINTIFY_SHOP_ID` | The Printify store the site sells from. |
| `SITE_URL` | Where Stripe sends customers back to. Empty means the address they shopped on. |
| `FLAT_SHIPPING_CENTS` | Shipping charged per order, in cents (default `599`). |
| `SHIP_COUNTRIES` | Countries you ship to, as comma-separated codes (default `US`). |
| `AUTO_SEND_TO_PRODUCTION` | `true` sends paid orders straight to print. `false` leaves them to the store's order approval setting. |

Shipping is a flat rate because Stripe needs the price before it knows the address. Set it near
your typical Printify shipping cost.

## Working on it

```sh
# See the design with example products, no accounts needed:
cd frontend && VITE_SAMPLE_PRODUCTS=true npm run dev

# The full stack locally (needs functions/.env and functions/.secret.local with the secrets):
npm --prefix functions run build && firebase emulators:start
cd frontend && npm run dev    # proxies /api to the emulators

# Tests for the pricing and order-building logic:
npm --prefix functions test
```

While developing, the storefront shows the example products whenever `/api/products` can't be
reached. A deployed site never does; it shows an error instead.

## If an order doesn't reach Printify

Each checkout has a document in Firestore's `checkouts` collection with its `status`:
`pending` (not paid yet), `submitted` (placed at Printify), `in_production`, or `failed` with
the `error`. Stripe retries failed webhooks for up to three days, so once you fix the setting that
caused the failure, the order goes through on the next retry. You can also resend the event from
the webhook's page in Stripe.
