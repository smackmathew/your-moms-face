import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { defineSecret, defineString } from "firebase-functions/params";
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import Stripe from "stripe";
import { PrintifyClient } from "./printify.js";
import { clientKey, countRequest, type Window } from "./ratelimit.js";
import { buildPrintifyOrder, CartError, priceCart, toStoreProduct, type CartItem, type PaidSession, type StoreProduct } from "./store.js";

// Spend cap: no function scales past this many instances, whatever the traffic.
setGlobalOptions({ maxInstances: 10 });

initializeApp();
const db = getFirestore();

// Set in functions/.env; the secrets with
// `firebase functions:secrets:set <NAME>`.
const printifyToken = defineSecret("PRINTIFY_API_TOKEN");
const stripeSecretKey = defineSecret("STRIPE_SECRET_KEY");
const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const printifyShopId = defineString("PRINTIFY_SHOP_ID");
// The site's own address, for Stripe's return links and Printify's product links. Never taken
// from request headers, so a forged Host header can't redirect customers elsewhere.
const siteUrl = defineString("SITE_URL", { default: "" });
const DEFAULT_SITE_URL = "https://sirhippo.com";
const site = () => (siteUrl.value() || DEFAULT_SITE_URL).replace(/\/$/, "");

// Each visitor can start this many checkouts per window; more get HTTP 429.
const CHECKOUT_LIMIT = 10;
const CHECKOUT_WINDOW_MS = 10 * 60 * 1000;

/** Counts a checkout attempt for this visitor. Fails closed: if the count can't be kept, it refuses. */
async function allowCheckout(key: string): Promise<boolean> {
  const ref = db.collection("rate_limits").doc(`checkout_${key}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const current = snap.exists ? (snap.data() as Window) : undefined;
    const { window, allowed } = countRequest(current, Date.now(), CHECKOUT_LIMIT, CHECKOUT_WINDOW_MS);
    tx.set(ref, window);
    return allowed;
  });
}

/** Logs an error's type and message only, never request bodies, headers or payloads. */
function errorSummary(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 500);
  return String(err).slice(0, 500);
}
const flatShippingCents = defineString("FLAT_SHIPPING_CENTS", { default: "599" });
const shipCountries = defineString("SHIP_COUNTRIES", { default: "US" });
const autoSendToProduction = defineString("AUTO_SEND_TO_PRODUCTION", { default: "false" });

// Trimmed because a pasted secret easily picks up a stray space or line break.
const printify = () => new PrintifyClient(printifyToken.value().trim(), printifyShopId.value().trim());
const stripe = () => new Stripe(stripeSecretKey.value().trim());

// Printify's API is rate limited, so each function instance keeps the catalog for a few minutes.
const CATALOG_TTL_MS = 5 * 60 * 1000;
let catalog: { at: number; products: StoreProduct[] } | null = null;

async function loadCatalog(): Promise<StoreProduct[]> {
  if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.products;
  const raw = await printify().listProducts();
  const products = raw.map(toStoreProduct).filter((p): p is StoreProduct => p !== null);
  catalog = { at: Date.now(), products };
  return products;
}

/** GET /api/products: the shop's products, ready for the storefront. */
export const products = onRequest({ secrets: [printifyToken] }, async (req, res) => {
  if (req.method !== "GET") {
    res.status(405).json({ error: "Use GET." });
    return;
  }
  try {
    const list = await loadCatalog();
    res.set("Cache-Control", "public, max-age=60, s-maxage=300");
    res.json({ products: list });
  } catch (err) {
    logger.error("Loading products from Printify failed", errorSummary(err));
    res.status(502).json({ error: "The shop couldn't load products right now. Try again in a minute." });
  }
});

/** POST /api/checkout { items: CartItem[] } → { url } of a Stripe Checkout page. */
export const checkout = onRequest({ secrets: [printifyToken, stripeSecretKey] }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Use POST." });
    return;
  }
  try {
    if (!(await allowCheckout(clientKey(req.get("x-forwarded-for"), req.ip)))) {
      logger.warn("Checkout rate limit reached");
      res.status(429).json({ error: "Too many checkout attempts. Wait a few minutes and try again." });
      return;
    }
  } catch (err) {
    logger.error("Checkout rate limit check failed", errorSummary(err));
    res.status(503).json({ error: "Checkout isn't available right now. Try again in a minute." });
    return;
  }
  let lines;
  try {
    const byId = new Map((await loadCatalog()).map((p) => [p.id, p]));
    lines = priceCart(req.body?.items, byId);
  } catch (err) {
    if (err instanceof CartError) {
      res.status(400).json({ error: err.message });
      return;
    }
    logger.error("Pricing the cart failed", errorSummary(err));
    res.status(502).json({ error: "Checkout isn't available right now. Try again in a minute." });
    return;
  }

  const base = site();
  try {
    const session = await stripe().checkout.sessions.create({
      mode: "payment",
      line_items: lines.map((l) => ({
        quantity: l.quantity,
        price_data: {
          currency: "usd",
          unit_amount: l.priceCents,
          product_data: {
            name: `${l.title} (${l.variantTitle})`,
            ...(l.image ? { images: [l.image] } : {}),
          },
        },
      })),
      shipping_address_collection: {
        allowed_countries: shipCountries
          .value()
          .split(",")
          .map((c) => c.trim().toUpperCase())
          .filter(Boolean) as Stripe.Checkout.SessionCreateParams.ShippingAddressCollection.AllowedCountry[],
      },
      shipping_options: [
        {
          shipping_rate_data: {
            type: "fixed_amount",
            display_name: "Standard shipping",
            fixed_amount: { amount: Number(flatShippingCents.value()), currency: "usd" },
          },
        },
      ],
      phone_number_collection: { enabled: true },
      success_url: `${base}/thanks?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}/cart`,
    });

    // The cart is kept here rather than in Stripe metadata, which caps each value at 500 characters.
    const items: CartItem[] = lines.map(({ productId, variantId, quantity }) => ({ productId, variantId, quantity }));
    await db.collection("checkouts").doc(session.id).set({
      items,
      status: "pending",
      created_at: FieldValue.serverTimestamp(),
    });
    res.json({ url: session.url });
  } catch (err) {
    logger.error("Creating the Stripe checkout failed", errorSummary(err));
    res.status(502).json({ error: "Checkout isn't available right now. Try again in a minute." });
  }
});

/**
 * In a Printify API store, clicking Publish only locks the product until the store confirms it.
 * Every few minutes this confirms each product waiting to publish, which marks it published in
 * Printify and puts it on the site. Unconfirmed products would unlock as unpublished after an hour.
 */
export const confirmPublishing = onSchedule({ schedule: "every 5 minutes", secrets: [printifyToken] }, async () => {
  const client = printify();
  const waiting = (await client.listProducts()).filter((p) => p.is_locked);
  const base = site();
  for (const p of waiting) {
    try {
      await client.publishingSucceeded(p.id, { id: p.id, handle: `${base}/products/${p.id}` });
      logger.info(`Published "${p.title}" (${p.id}) to the site`);
    } catch (err) {
      logger.error(`Couldn't confirm publishing for "${p.title}" (${p.id})`, errorSummary(err));
    }
  }
  if (waiting.length > 0) {
    catalog = null;
    logger.info(`Confirmed ${waiting.length} product(s) waiting to publish`);
  }
});

/** Stripe calls this when a checkout is paid; it places the order at Printify. */
export const stripeWebhook = onRequest(
  { secrets: [printifyToken, stripeSecretKey, stripeWebhookSecret] },
  async (req, res) => {
    let event: Stripe.Event;
    try {
      event = stripe().webhooks.constructEvent(req.rawBody, req.get("stripe-signature") ?? "", stripeWebhookSecret.value().trim());
    } catch (err) {
      // Only the reason: the rejected request's body is untrusted and stays out of the logs.
      logger.warn("Rejected a webhook with a bad signature", errorSummary(err));
      res.status(400).send("Bad signature");
      return;
    }

    let sessionId: string | null = null;
    if (event.type === "checkout.session.completed" && event.data.object.payment_status === "paid") {
      sessionId = event.data.object.id;
    } else if (event.type === "checkout.session.async_payment_succeeded") {
      sessionId = event.data.object.id;
    }
    if (!sessionId) {
      res.json({ received: true });
      return;
    }

    try {
      await fulfill(sessionId);
      res.json({ received: true });
    } catch (err) {
      logger.error(`Placing the Printify order for ${sessionId} failed`, errorSummary(err));
      // A non-2xx answer makes Stripe retry the delivery later.
      res.status(500).send("Fulfillment failed");
    }
  },
);

async function fulfill(sessionId: string): Promise<void> {
  const ref = db.collection("checkouts").doc(sessionId);

  // Claim the checkout so a repeated or simultaneous webhook can't place the order twice.
  const items = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new Error(`No saved cart for checkout ${sessionId}`);
    const status = snap.get("status");
    if (status !== "pending" && status !== "failed") return null;
    tx.update(ref, { status: "submitting" });
    return snap.get("items") as CartItem[];
  });
  if (!items) {
    logger.info(`Checkout ${sessionId} was already handled`);
    return;
  }

  let printifyOrderId: string;
  try {
    const session = await stripe().checkout.sessions.retrieve(sessionId);
    const order = buildPrintifyOrder(paidSession(session), items);
    ({ id: printifyOrderId } = await printify().createOrder(order));
  } catch (err) {
    await ref.update({ status: "failed", error: errorSummary(err) });
    throw err;
  }
  await ref.update({ status: "submitted", printify_order_id: printifyOrderId, submitted_at: FieldValue.serverTimestamp() });
  logger.info(`Checkout ${sessionId} placed as Printify order ${printifyOrderId}`);

  // The order exists at Printify now, so a failure here must not let Stripe's retry place it again.
  // It stays "On hold" in Printify, where it can be sent to production by hand.
  if (autoSendToProduction.value() === "true") {
    try {
      await printify().sendToProduction(printifyOrderId);
      await ref.update({ status: "in_production" });
    } catch (err) {
      logger.error(`Printify order ${printifyOrderId} was placed but not sent to production`, errorSummary(err));
    }
  }
}

function paidSession(s: Stripe.Checkout.Session): PaidSession {
  // Newer Stripe API versions moved shipping details under collected_information.
  const loose = s as unknown as {
    shipping_details?: PaidSession["shipping"];
    collected_information?: { shipping_details?: PaidSession["shipping"] };
  };
  return {
    id: s.id,
    email: s.customer_details?.email ?? null,
    phone: s.customer_details?.phone ?? null,
    shipping: loose.collected_information?.shipping_details ?? loose.shipping_details ?? null,
  };
}
