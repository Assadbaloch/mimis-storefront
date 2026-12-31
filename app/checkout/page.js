'use client';
import LineOptions from '@/components/LineOptions';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useCart } from '@/lib/cart';
import { useLocation } from '@/lib/location';
import { formatPrice } from '@/lib/format';
import { REDEMPTION_CODE_KEY, MEMBER_PHONE_KEY, formatPhoneInput } from '@/lib/loyalty';
import { readContact, saveContact, clearContact, fetchMemberContact, fillBlanks } from '@/lib/customer';
import MemberRewardsPanel from '@/components/MemberRewardsPanel';
import PromoBanner from '@/components/PromoBanner';
import OrderTypePicker from '@/components/OrderTypePicker';
import WhenPicker from '@/components/WhenPicker';
import HandoffPicker, { useHandoffChoice } from '@/components/HandoffPicker';
import { useStoreStatus } from '@/lib/useStoreStatus';
import { whenShort, whenLong, opensSentence, orderingState } from '@/lib/storeHours';
import { getSupabasePublicClient } from '@/lib/supabaseClient';
import EmailOptIn from '@/components/EmailOptIn';
import { EMAIL_CONSENT_VERSION, looksLikeEmail } from '@/lib/emailConsent';
import SmsOptIn from '@/components/SmsOptIn';
import BasketStoreNotice, { useBasketMismatch } from '@/components/BasketStoreNotice';
import { smsConsentFields } from '@/lib/smsConsent';

// Session-scoped (not localStorage): this mirrors a live, ~15-minute Clover
// checkout session, not something that should survive past the browser tab
// closing the way mimis-last-order (order tracking) does. Guarded by
// REVIEW_TTL_MS below so a stale entry never masks a genuinely new order.
const REVIEW_STORAGE_KEY = 'mimis-checkout-review';
const REVIEW_TTL_MS = 15 * 60 * 1000;

function readStoredReview() {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(REVIEW_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.savedAt || Date.now() - parsed.savedAt > REVIEW_TTL_MS) {
      window.sessionStorage.removeItem(REVIEW_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function storeReview(result) {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(REVIEW_STORAGE_KEY, JSON.stringify({ ...result, savedAt: Date.now() }));
  } catch { /* ignore */ }
}

// Fingerprint of the basket. Used to decide whether a saved review still
// describes what is currently in the cart -- see the staleness effect below.
function cartSignature(items) {
  return items.map((i) => `${i._key}x${i.quantity}`).sort().join('|');
}

function clearStoredReview() {
  if (typeof window === 'undefined') return;
  try { window.sessionStorage.removeItem(REVIEW_STORAGE_KEY); } catch { /* ignore */ }
}

// 2026-12-18: shown when Clover sends the customer back. A failed payment
// returns to /checkout?error=payment-failed, a cancel to /checkout. Before this
// the page ignored both: a declined customer saw no message and usually started
// over (one customer tried 7 times on 2026-12-17 and never paid).
function PaymentReturnNotice({ kind, phone }) {
  if (!kind) return null;
  const tel = String(phone || '').replace(/\D/g, '');
  // display_phone is stored as +1XXXXXXXXXX; show it the way people write it.
  const ten = tel.length === 11 && tel.startsWith('1') ? tel.slice(1) : tel;
  const shown = ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : phone;
  return (
    <div role="alert" className="rounded-app border border-highlight-line bg-highlight-wash p-4 mb-6 text-left">
      <p className="text-app font-semibold">
        {kind === 'failed' ? 'Your payment didn\u2019t go through' : 'Payment not finished'}
      </p>
      <p className="text-app-soft text-sm mt-1">
        {kind === 'failed'
          ? 'You have not been charged. Please check the card number, expiry date and CVV, and that the ZIP code matches your card\u2019s billing address, or try another card.'
          : 'You have not been charged. You can continue to payment whenever you\u2019re ready.'}
      </p>
      {tel && (
        <p className="text-app-soft text-sm mt-1">
          Rather order by phone? <a href={`tel:${tel}`} className="text-highlight font-semibold">Call {shown}</a>
        </p>
      )}
    </div>
  );
}

export default function CheckoutPage() {
  const { items, totalCents } = useCart();
  const { location, current: currentStore } = useLocation();
  // Basket from the other store: say so and stop here (BasketStoreNotice).
  const mismatch = useBasketMismatch();
  // A message about the old store must not stay after switching.
  useEffect(() => { setError(''); }, [location]);
  // '' until the customer picks Pickup or Delivery -- nothing is pre-selected
  // (owner decision 2026-09-25: a pre-selected pickup was ordered by mistake).
  const [orderType, setOrderType] = useState('');
  // Delivery hand-over (2026-12-31): '' until chosen; only asked when switched on.
  const askHandoff = useHandoffChoice(orderType === 'delivery');
  const [handoff, setHandoff] = useState('');
  // Pre-orders (2026-10-24): "Order now" or "Pre-order for later". Only shown
  // when the owner has switched website pre-orders on (WhenPicker renders
  // nothing otherwise), so with them off checkout is unchanged.
  const storeStatus = useStoreStatus(location, orderType === 'delivery' ? 'delivery' : 'pickup');
  const [when, setWhen] = useState({ mode: 'now', at: null });
  const [timesKey, setTimesKey] = useState(0);
  const preorderOn = !!storeStatus?.preorders_enabled;
  const isPreorder = preorderOn && when.mode === 'later' && !!when.at;
  const cannotOrderNow = preorderOn && (storeStatus.paused || (!storeStatus.open_now && !isPreorder));
  // Pre-orders off and the store closed: no ordering (the server refuses it too).
  const closedNoPreorder = orderingState(storeStatus) === 'closed';
  const [form, setForm] = useState({
    first_name: '', last_name: '', phone_number: '', email: '', notes: '',
    address_line1: '', address_line2: '', city: '', state: '', postal_code: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [rewardCode, setRewardCode] = useState(null);
  const [discountCents, setDiscountCents] = useState(0);
  const [redirectNotice, setRedirectNotice] = useState('');
  // 'failed' | 'cancelled' | '' -- see PaymentReturnNotice.
  const [paymentReturn, setPaymentReturn] = useState('');
  const [promoCode, setPromoCode] = useState('');
  // Marketing email opt-in: unchecked by default, never required (lib/emailConsent.js).
  const [emailOptIn, setEmailOptIn] = useState(false);
  // SMS consent (A2P): two separate boxes, unchecked by default, optional.
  const [smsTxn, setSmsTxn] = useState(false);
  const [smsMkt, setSmsMkt] = useState(false);
  const [promoCodesActive, setPromoCodesActive] = useState(false);
  // Live preview of the promotion this phone number qualifies for, shown on
  // this first step. Read-only (mimis.preview_order_discount_v2, 2026-11-12:
  // the server prices the basket and leaves deals out -- deals are already
  // discounted, so the online offers never apply to them); the amount actually
  // charged is decided again by the server when the order is placed.
  const [promoPreview, setPromoPreview] = useState(null);
  // Show the promo-code field only while a live code-based promotion exists
  // for this store. The RPC returns true/false only -- never the codes.
  useEffect(() => {
    let cancelled = false;
    getSupabasePublicClient().rpc('promo_codes_active', { p_location: location }).then(({ data, error }) => {
      if (cancelled) return;
      if (error) console.error('promo_codes_active', error.message);
      setPromoCodesActive(data === true);
    });
    return () => { cancelled = true; };
  }, [location]);
  // Initialized lazily from sessionStorage so a refresh (or the browser
  // restoring a backgrounded tab) lands back on the real order review
  // instead of the "Nothing to check out" screen -- the order already
  // exists server-side and the cart is already cleared by that point, so
  // losing this state previously meant losing the only place the customer
  // could see their total or get back to Clover.
  const [checkoutResult, setCheckoutResult] = useState(() => readStoredReview());
  const [redirecting, setRedirecting] = useState(false);
  const [prefilled, setPrefilled] = useState(false);

  // Belt-and-suspenders: re-check on mount too, in case this component
  // instance was created before hydration had access to sessionStorage.
  useEffect(() => {
    if (!checkoutResult) {
      const stored = readStoredReview();
      if (stored) setCheckoutResult(stored);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Back from Clover: say what happened, and record it so failed payments are
  // countable (Clover only ever tells the system about APPROVED payments).
  // mimis.log_checkout_return never blocks the page; a failure is logged only.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const failed = params.get('error') === 'payment-failed';
    let fromClover = false;
    try { fromClover = !!document.referrer && /(^|\.)clover\.com$/i.test(new URL(document.referrer).hostname); } catch { /* ignore */ }
    if (!failed && !fromClover) return;
    setPaymentReturn(failed ? 'failed' : 'cancelled');
    if (failed) {
      params.delete('error');
      const qs = params.toString();
      try { window.history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '')); } catch { /* ignore */ }
    }
    const stored = readStoredReview();
    try {
      getSupabasePublicClient().rpc('log_checkout_return', {
        p_order_id: stored?.order_id || null,
        p_order_number: stored?.order_number || null,
        p_kind: failed ? 'failed' : 'cancelled',
        p_user_agent: String(window.navigator?.userAgent || '').slice(0, 300),
      }).then(({ error }) => { if (error) console.error('log_checkout_return', error.message); });
    } catch (e) { console.error('log_checkout_return', e); }
  }, []);

  // Pre-fill from this device's last checkout, then top up any still-blank
  // fields from the loyalty record if this device already knows the customer's
  // phone. Both paths fill blanks only, so anything typed always wins -- the
  // async one can land after the customer has started typing.
  useEffect(() => {
    const saved = readContact();
    let known = null;

    if (saved) {
      setForm((f) => fillBlanks(f, saved));
      known = saved.phone_number;
      setPrefilled(true);
    }
    if (!known && typeof window !== 'undefined') {
      try { known = window.localStorage.getItem(MEMBER_PHONE_KEY); } catch { /* ignore */ }
    }
    if (!known) return;

    let cancelled = false;
    fetchMemberContact(known).then((member) => {
      if (cancelled || !member) return;
      setForm((f) => {
        const next = fillBlanks(f, member);
        if (!next.phone_number && member.phone_number) {
          next.phone_number = formatPhoneInput(member.phone_number);
        }
        return next;
      });
      setPrefilled(true);
    });
    return () => { cancelled = true; };
  }, []);

  function forgetMe() {
    clearContact();
    setForm({
      first_name: '', last_name: '', phone_number: '', email: '', notes: '',
      address_line1: '', address_line2: '', city: '', state: '', postal_code: '',
    });
    setPrefilled(false);
  }

  // Submitting swaps a long form for a much shorter summary WITHOUT changing
  // route, so nothing else resets the scroll: the customer pressed a button at
  // the bottom of the form and stayed at that offset, which is now past the end
  // of the summary -- landing them in the footer with the order total somewhere
  // above them. Route-level scroll handling cannot see this because the URL
  // never changes; it has to be handled here, at the swap itself.
  useEffect(() => {
    if (!checkoutResult || typeof window === 'undefined') return;
    window.scrollTo(0, 0);
  }, [checkoutResult]);

  // Is the saved review still about THIS basket?
  //
  // The cart is no longer emptied when an order is created, so "cart is not
  // empty" can no longer stand in for "a new order was started" -- an unpaid
  // order legitimately coexists with the basket it was built from. Comparing
  // the basket fingerprint captured at submit time answers it exactly:
  //   * unchanged  -> the review still describes this cart, keep offering the
  //                   payment link so an abandoned payment can be resumed.
  //   * changed    -> the customer edited their order, so the review (and the
  //                   Clover session behind it) is stale and must be dropped.
  useEffect(() => {
    if (!checkoutResult || items.length === 0) return;
    if (checkoutResult.cart_sig && checkoutResult.cart_sig === cartSignature(items)) return;
    clearStoredReview();
    setCheckoutResult(null);
  }, [items, checkoutResult]);
  // Client-side preview only -- the server (Online Order Intake workflow)
  // independently re-validates the redemption code against this same
  // phone number and is the actual source of truth for discount_cents,
  // shown on the checkoutResult screen below. This just keeps the
  // pre-submit total from looking wrong while a reward is selected.
  // Promotion vs points reward: unless the promotion allows stacking, the
  // bigger of the two applies -- the same rule the server uses.
  // 2026-11-12 (owner): offers AND points rewards skip deals. The server
  // preview returns the food subtotal without deals (promotion_base_cents);
  // the reward is capped at it, exactly as apply_order_discounts does.
  const eligibleCents = promoPreview?.basket_ok ? Math.max(Number(promoPreview.promotion_base_cents) || 0, 0) : null;
  const rewardCents = eligibleCents === null ? discountCents : Math.min(discountCents, eligibleCents);
  const promoCents = promoPreview?.amount_cents || 0;
  const promoStacks = !!promoPreview?.stacks_with_rewards;
  const discountLinesPreview = [];
  if (promoCents > 0 && (promoStacks || promoCents > rewardCents)) {
    discountLinesPreview.push({ label: promoPreview.label || 'Promotion', amount_cents: promoCents });
  }
  if (rewardCents > 0 && (promoStacks || rewardCents >= promoCents)) {
    discountLinesPreview.push({ label: 'Reward discount', amount_cents: rewardCents });
  }
  const shownDiscountCents = Math.min(
    discountLinesPreview.reduce((sum, l) => sum + l.amount_cents, 0),
    Math.max(totalCents - 1, 0),
    eligibleCents === null ? Infinity : eligibleCents,
  );
  const rewardBeaten = rewardCents > 0 && promoCents > rewardCents && !promoStacks;
  const dueCents = Math.max(totalCents - shownDiscountCents, 0);
  const taxRateBps = promoPreview?.tax_rate_bps ?? null;
  const previewTaxCents = taxRateBps === null ? null : Math.round((dueCents * taxRateBps) / 10000);
  const payCents = previewTaxCents === null ? dueCents : dueCents + previewTaxCents;

  const phoneDigits = form.phone_number.replace(/\D/g, '');
  // The basket in the same shape checkout sends (the server prices it).
  const previewItems = items.map((i) => ({
    clover_item_id: i.clover_item_id,
    options: Array.isArray(i.options) ? i.options : (i.modifiers || []).map((m) => m.clover_modifier_id).filter(Boolean),
    name: i.name,
    price_cents: i.price_cents,
    quantity: i.quantity,
    modifiers: i.modifiers || [],
    special_instructions: i.special_instructions || '',
  }));
  const previewItemsKey = JSON.stringify(previewItems);
  const dealsLeftOut = (promoPreview?.excluded_cents || 0) > 0 && (promoPreview?.promotions_enabled === true || discountCents > 0);
  useEffect(() => {
    if (phoneDigits.length < 10 || totalCents <= 0) { setPromoPreview(null); return undefined; }
    let cancelled = false;
    const t = setTimeout(() => {
      getSupabasePublicClient()
        .rpc('preview_order_discount_v2', {
          p_phone: phoneDigits, p_location: location, p_order_type: orderType || 'pickup',
          p_items: previewItems, p_promo_code: promoCode.trim() || null,
        })
        .then(({ data, error }) => {
          if (cancelled) return;
          if (error) { console.error('preview_order_discount_v2', error.message); setPromoPreview(null); return; }
          setPromoPreview(data && typeof data === 'object' ? data : null);
        });
    }, 350);
    return () => { cancelled = true; clearTimeout(t); };
  }, [phoneDigits, location, orderType, totalCents, promoCode, previewItemsKey]);

  // MemberRewardsPanel owns localStorage persistence for the active code --
  // this just mirrors its current value so handleSubmit can send it, and so
  // the success/failure copy below can reference it. Selecting, swapping, or
  // removing a reward all flow through onCodeChange, applied automatically;
  // no code to copy/paste.
  function handleCodeChange(code) {
    setRewardCode(code);
  }

  // If the member identifies themselves to the rewards panel with a phone
  // number and the order form's own phone field is still empty, save them
  // re-typing it -- same person, same number, almost always.
  function handlePhoneIdentified(phone) {
    setForm((f) => (f.phone_number ? f : { ...f, phone_number: phone }));
  }

  // Order is already created server-side (pending_payment) and the cart is
  // already cleared by this point -- show the real math before sending them
  // to Clover instead of falling through to the empty-cart screen below.
  // Guarded on an empty cart so a live cart always wins over a saved review;
  // the effect above clears the stored copy, this stops it rendering even for
  // the single frame before that runs.
  if (checkoutResult && (items.length === 0 || checkoutResult.cart_sig === cartSignature(items))) {
    const { order_number, order_total_cents, discount_cents, delivery_fee_cents, tax_cents, total_due_cents } = checkoutResult;
    const discountLines = Array.isArray(checkoutResult.discount_lines) && checkoutResult.discount_lines.length
      ? checkoutResult.discount_lines
      : (discount_cents > 0 ? [{ label: 'Reward discount', amount_cents: discount_cents }] : []);
    return (
      <div className="max-w-md mx-auto px-5 py-16">
        <h1 className="font-serif font-bold text-2xl text-app mb-1">Order #{order_number}</h1>
        <p className="text-app-soft mb-6 text-sm">Review your total, then continue to Clover&rsquo;s secure checkout to pay.</p>
        <PaymentReturnNotice kind={paymentReturn} phone={currentStore?.display_phone} />
        {checkoutResult.scheduled_for && (
          <div className="rounded-app border border-highlight-line bg-highlight-wash p-4 mb-6">
            <p className="text-app font-semibold">Pre-order</p>
            <p className="text-app-soft text-sm mt-0.5">
              {checkoutResult.order_type === 'delivery'
                ? `Delivery on ${whenLong(checkoutResult.scheduled_for).replace(' at ', ' around ')}`
                : `Pickup on ${whenLong(checkoutResult.scheduled_for)}`}
            </p>
          </div>
        )}

        <div className="rounded-app border border-line bg-surface p-5 mb-6">
          <div className="flex justify-between text-sm py-1">
            <span className="text-app-soft">Subtotal</span>
            <span className="text-app-soft">{formatPrice(order_total_cents)}</span>
          </div>
          {delivery_fee_cents > 0 && (
            <div className="flex justify-between text-sm py-1">
              <span className="text-app-soft">Delivery fee</span>
              <span className="text-app-soft">{formatPrice(delivery_fee_cents)}</span>
            </div>
          )}
          {/* One line per discount the SERVER applied (promotion and/or
              reward) -- labels and amounts come from the checkout response,
              never computed here. */}
          {discountLines.map((l, i) => (
            <div key={i} className="flex justify-between text-sm py-1">
              <span className="text-highlight">{l.label === 'Reward' ? 'Reward discount' : l.label}</span>
              <span className="text-highlight">&minus;{formatPrice(l.amount_cents)}</span>
            </div>
          ))}
          {/* Sales tax. Shown AFTER the discount because that is the order the
              server charges in: tax is calculated on the discounted food
              subtotal, so listing it above the discount would imply it was
              taxed on the full price. The number itself always comes from the
              server -- never recomputed here -- because this figure and the
              amount Clover charges have to be the same number, and payment
              reconciliation matches them to the cent. */}
          {tax_cents > 0 && (
            <div className="flex justify-between text-sm py-1">
              <span className="text-app-soft">Sales tax</span>
              <span className="text-app-soft">{formatPrice(tax_cents)}</span>
            </div>
          )}
          <div className="flex justify-between pt-3 mt-2 border-t border-line">
            <span className="text-app font-semibold">Total due</span>
            <span className="text-highlight font-serif font-semibold text-lg">{formatPrice(total_due_cents)}</span>
          </div>
        </div>

        {redirectNotice && <p className="text-app-soft text-sm mb-4">{redirectNotice}</p>}

        <button
          type="button"
          onClick={handleContinueToPayment}
          disabled={redirecting}
          className="btn-primary w-full justify-center !flex disabled:opacity-50"
        >
          {redirecting ? 'Redirecting…' : `Continue to Secure Payment — ${formatPrice(total_due_cents)}`}
        </button>
        {paymentReturn === 'failed' && items.length > 0 && (
          <button
            type="button"
            onClick={() => { clearStoredReview(); setCheckoutResult(null); }}
            className="w-full text-center text-sm text-highlight underline mt-3"
          >
            Payment page not working? Start checkout again
          </button>
        )}
        <p className="text-app-faint text-xs text-center mt-3">You&rsquo;ll be redirected to Clover&rsquo;s secure checkout to complete payment.</p>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="max-w-md mx-auto px-5 py-24 text-center">
        <PaymentReturnNotice kind={paymentReturn} phone={currentStore?.display_phone} />
        <h1 className="font-serif font-bold text-2xl text-app mb-3">Nothing to check out</h1>
        <Link href="/menu" className="btn-primary">Browse the Menu</Link>
      </div>
    );
  }

  function update(field) {
    return (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setRedirectNotice('');
    if (mismatch) {
      window.scrollTo(0, 0);
      return;
    }

    // Same 10-digit validation the server (app/api/checkout and the Online
    // Order Intake workflow) enforces -- catching it here means a mistyped
    // or malformed number never even makes a network round trip, instead of
    // silently producing a $0 delivery fee later (what "89865342183" did).
    const phoneDigits = form.phone_number.replace(/\D/g, '');
    const validPhone = phoneDigits.length === 10 || (phoneDigits.length === 11 && phoneDigits[0] === '1');
    if (orderType !== 'pickup' && orderType !== 'delivery') {
      setError('Please choose Pickup or Delivery.');
      return;
    }
    if (!phoneDigits) {
      setError('Phone number is required.');
      return;
    }
    if (!validPhone) {
      setError('Please enter a valid 10-digit phone number.');
      return;
    }

    if (closedNoPreorder) {
      setError(`We’re closed right now. ${opensSentence(storeStatus)}`.trim());
      return;
    }
    if (cannotOrderNow) {
      setError(storeStatus.paused ? 'We’re not taking orders for a short while. Please try again soon.' : 'Please choose a time for your pre-order.');
      return;
    }
    if (preorderOn && when.mode === 'later' && !when.at) {
      setError('Please choose a time for your pre-order.');
      return;
    }

    if (orderType === 'delivery') {
      if (!form.address_line1.trim() || !form.city.trim() || !form.state.trim() || !form.postal_code.trim()) {
        setError('Please fill in your full delivery address.');
        return;
      }
      if (askHandoff && !handoff) {
        setError('Please choose: leave it at my door, or hand it to me.');
        return;
      }
    }

    const delivery_address = orderType === 'delivery' ? {
      address_line1: form.address_line1.trim(),
      ...(form.address_line2.trim() && { address_line2: form.address_line2.trim() }),
      city: form.city.trim(),
      state: form.state.trim(),
      postal_code: form.postal_code.trim(),
      phone: form.phone_number.trim(),
      contact_name: `${form.first_name} ${form.last_name}`.trim(),
      ...(askHandoff && handoff && { handoff }),
    } : undefined;

    setSubmitting(true);
    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          order_type: orderType,
          scheduled_for: isPreorder ? when.at : undefined,
          // Was hardcoded to 'Madison Heights' until 2026-08-10, which meant
          // every online order landed at that store no matter what the
          // customer wanted -- Warren was unreachable online. Now carries the
          // store the basket was actually built from.
          location,
          redemption_code: rewardCode || undefined,
          promo_code: promoCode.trim() || undefined,
          email_marketing_opt_in: emailOptIn && looksLikeEmail(form.email),
          consent_version: emailOptIn && looksLikeEmail(form.email) ? EMAIL_CONSENT_VERSION : undefined,
          ...smsConsentFields(smsTxn, smsMkt),
          delivery_address,
          // The server prices every order from the menu (price_online_items):
          // what it needs is the Clover item id and the chosen option ids.
          // name/price_cents stay for the transition only.
          items: items.map((i) => ({
            clover_item_id: i.clover_item_id,
            options: Array.isArray(i.options) ? i.options : (i.modifiers || []).map((m) => m.clover_modifier_id).filter(Boolean),
            name: i.name,
            price_cents: i.price_cents,
            quantity: i.quantity,
            modifiers: i.modifiers || [],
            special_instructions: i.special_instructions || '',
          })),
        }),
      });
      const data = await res.json();

      if (!res.ok || !data.success) {
        setError(data.error || 'Something went wrong starting checkout.');
        // The time filled up or passed, or the store closed meanwhile: reload
        // the times so the picker moves to what is really available.
        if (data.reason === 'time_unavailable' || data.reason === 'closed_now' || data.reason === 'paused') setTimesKey((k) => k + 1);
        setSubmitting(false);
        return;
      }

      window.localStorage.setItem('mimis-last-order', JSON.stringify({
        order_id: data.order_id,
        order_number: data.order_number,
        created_at: new Date().toISOString(),
      }));
      // This device's last few orders, for "Order again" on the menu
      // (components/OrderAgain.jsx). Kept only in this browser.
      try {
        const hist = JSON.parse(window.localStorage.getItem('mimis-order-history') || '[]');
        hist.unshift({
          location,
          at: new Date().toISOString(),
          order_number: data.order_number,
          items: items.map((i) => ({
            clover_item_id: i.clover_item_id,
            name: i.name,
            quantity: i.quantity,
            options: Array.isArray(i.options) ? i.options : (i.modifiers || []).map((m) => m.clover_modifier_id).filter(Boolean),
            special_instructions: i.special_instructions || '',
            image_url: i.image_url || null,
          })),
        });
        window.localStorage.setItem('mimis-order-history', JSON.stringify(hist.slice(0, 3)));
      } catch { /* storage full or blocked: Order again just won't show */ }
      // Only remembered once an order actually went through -- details from an
      // abandoned attempt are not worth carrying forward.
      saveContact(form, orderType);
      // NOTE: the cart is deliberately NOT cleared here. This point is only
      // "order created, awaiting payment" -- the customer has not paid yet and
      // may well come back from Clover without paying. Emptying the basket now
      // meant an abandoned payment destroyed the whole order and they had to
      // rebuild it from scratch. It is cleared once payment is actually
      // confirmed instead (see OrderStatusView).

      const discount = data.discount_cents || 0;
      const lines = Array.isArray(data.discount_lines) ? data.discount_lines : null;
      const rewardApplied = lines ? lines.some((l) => l.source === 'reward') : discount > 0;
      const promoApplied = lines ? lines.some((l) => l.source === 'promotion') : false;
      if (rewardCode && !rewardApplied && promoApplied) {
        // A bigger promotion won; the reward stays in their account for next time.
        setRedirectNotice('A bigger promotion was applied instead of your reward — your reward is saved for next time.');
      } else if (rewardCode && rewardApplied) {
        // Valid for this phone number and applied server-side -- clear it so
        // it can’t show up as "still pending" on the next order.
        window.localStorage.removeItem(REDEMPTION_CODE_KEY);
      } else if (rewardCode && !rewardApplied) {
        // Code didn’t match this phone number (or is expired/already used)
        // -- left pending so they can retry after fixing the phone, but the
        // order still goes through at full price rather than blocking.
        setRedirectNotice('That reward didn’t apply (check the phone number matches your rewards account) — continuing at full price…');
      }

      const deliveryFee = data.delivery_fee_cents || 0;
      const subtotal = data.order_total_cents ?? totalCents;
      // Never computed client-side. The server owns the rate (it is per
      // location, in mimis.store_locations) and owns the rounding, and it is
      // the server's figure that Clover charges -- a browser-side guess that
      // differed by a cent would show the customer one price and bill another.
      const tax = data.tax_cents || 0;

      // Show the real order math (subtotal, delivery fee, reward discount, total due) and
      // let the customer hit "Continue" themselves, rather than silently
      // redirecting to Clover on a timer -- that’s what was hiding the
      // discount math entirely on fast connections / short timers.
      const result = {
        checkout_url: data.checkout_url,
        // 2026-12-18: lets a return from Clover be recorded against the order.
        order_id: data.order_id || null,
        order_number: data.order_number,
        order_total_cents: subtotal,
        discount_cents: discount,
        discount_lines: lines || undefined,
        delivery_fee_cents: deliveryFee,
        tax_cents: tax,
        total_due_cents: data.total_due_cents ?? (subtotal + deliveryFee + tax - discount),
        // Captured so a later edit to the basket can invalidate this review.
        cart_sig: cartSignature(items),
        scheduled_for: data.scheduled_for || null,
        order_type: orderType,
      };
      setCheckoutResult(result);
      storeReview(result);
      setSubmitting(false);
    } catch (err) {
      setError('Could not reach the order system. Please try again.');
      setSubmitting(false);
    }
  }

  function handleContinueToPayment() {
    setRedirecting(true);
    window.location.href = checkoutResult.checkout_url;
  }

  return (
    <div className="max-w-xl mx-auto px-5 py-16">
      <h1 className="font-serif font-bold text-3xl md:text-4xl text-app mb-2">Checkout</h1>
      <p className="text-app-soft mb-6">
        {orderType === 'delivery'
          ? `Delivered from our ${currentStore?.display_name || location} location.`
          : orderType === 'pickup'
            ? `Pickup from ${currentStore?.display_name || location}${currentStore?.display_address ? ` — ${currentStore.display_address}` : ''}.`
            : `Ordering from ${currentStore?.display_name || location}.`}
      </p>

      <PaymentReturnNotice kind={paymentReturn} phone={currentStore?.display_phone} />
      <BasketStoreNotice mismatch={mismatch} />
      <OrderTypePicker value={orderType} onChange={setOrderType} status={storeStatus} />

      {orderType && (
        <WhenPicker location={location} orderType={orderType} status={storeStatus}
          value={when} onChange={setWhen} refreshKey={timesKey} />
      )}

      {closedNoPreorder && (
        <div className="rounded-app border border-highlight-line bg-highlight-wash p-4 mb-6" role="status">
          <p className="text-app font-semibold">We&rsquo;re closed right now.</p>
          <p className="text-app-soft text-sm mt-0.5">{opensSentence(storeStatus)} Online ordering opens when we do.</p>
        </div>
      )}

      <div className="rounded-app border border-line bg-surface p-5 mb-6">
        {items.map((i) => (
          <div key={i._key} className="flex justify-between gap-3 text-sm py-1.5">
            <span className="text-app-soft">
              {i.quantity}&times; {i.name}
              <LineOptions modifiers={i.modifiers} />
            </span>
            <span className="text-app-soft whitespace-nowrap">{formatPrice(i.price_cents * i.quantity)}</span>
          </div>
        ))}
        <div className="flex justify-between pt-3 mt-2 border-t border-line">
          <span className="text-app font-semibold">Subtotal</span>
          <span className={`font-serif font-semibold text-lg ${shownDiscountCents > 0 ? 'text-app-soft line-through' : 'text-highlight'}`}>
            {formatPrice(totalCents)}
          </span>
        </div>
        {orderType === 'delivery' && (
          <div className="flex justify-between text-sm py-1">
            <span className="text-app-faint">Delivery fee</span>
            <span className="text-app-faint">calculated at checkout</span>
          </div>
        )}
        {discountLinesPreview.map((l, i) => (
          <div key={i} className="flex justify-between text-sm py-1 animate-fade-in">
            <span className="text-highlight font-semibold">{l.label}</span>
            <span className="text-highlight font-semibold">&minus;{formatPrice(l.amount_cents)}</span>
          </div>
        ))}
        {previewTaxCents !== null && previewTaxCents > 0 && (
          <div className="flex justify-between text-sm py-1">
            <span className="text-app-soft">Sales tax</span>
            <span className="text-app-soft">{formatPrice(previewTaxCents)}</span>
          </div>
        )}
        {(shownDiscountCents > 0 || previewTaxCents !== null) && (
          <div className="flex justify-between pt-2 mt-1 border-t border-line">
            <span className="text-app font-semibold">Total due{orderType === 'delivery' ? ' (before delivery)' : ''}</span>
            <span className="text-highlight font-serif font-semibold text-lg">{formatPrice(payCents)}</span>
          </div>
        )}
        {promoCents > 0 && (
          <p className="mt-2 text-xs text-app-soft">
            {rewardBeaten
              ? 'Your offer is bigger than your reward, so the offer applies and your reward is saved for next time.'
              : 'Applied automatically when you place the order.'}
          </p>
        )}
        {dealsLeftOut && (
          <p className="mt-2 text-xs text-app-soft">Deals are already discounted, so online offers and rewards don&rsquo;t apply to them.</p>
        )}
        {phoneDigits.length < 10 && (
          <p className="mt-2 text-xs text-app-faint">Enter your phone number below to see any offer you qualify for.</p>
        )}
      </div>

      <div className="mb-8">
        <MemberRewardsPanel
          onCodeChange={handleCodeChange}
          onPhoneIdentified={handlePhoneIdentified}
          onDiscountChange={setDiscountCents}
        />
      </div>

      <PromoBanner placement="checkout" className="!px-0 !mx-0" />

      <form onSubmit={handleSubmit} className="space-y-4">
        {prefilled && (
          <div className="flex items-center justify-between gap-3 rounded-app-sm border border-line bg-surface px-4 py-2.5">
            <p className="text-app-soft text-xs">Your details are filled in from last time.</p>
            <button type="button" onClick={forgetMe} className="text-app-faint hover:text-app-soft text-xs shrink-0 underline">
              Not you?
            </button>
          </div>
        )}
        <div className="grid grid-cols-2 gap-4">
          <input required placeholder="First name" value={form.first_name} onChange={update('first_name')} className="input" />
          <input placeholder="Last name" value={form.last_name} onChange={update('last_name')} className="input" />
        </div>
        <input required type="tel" placeholder="Phone number*" value={form.phone_number} onChange={update('phone_number')} className="input w-full" />
        <SmsOptIn txn={smsTxn} mkt={smsMkt} onTxn={setSmsTxn} onMkt={setSmsMkt} idPrefix="checkout-sms" className="-mt-1" />
        <input type="email" placeholder="Email (optional, for your receipt)" value={form.email} onChange={update('email')} className="input w-full" />
        {looksLikeEmail(form.email) && <EmailOptIn checked={emailOptIn} onChange={setEmailOptIn} className="-mt-1" />}

        {orderType === 'delivery' && (
          <div className="space-y-4">
            <input required placeholder="Street address*" value={form.address_line1} onChange={update('address_line1')} className="input w-full" />
            <input placeholder="Apt / suite (optional)" value={form.address_line2} onChange={update('address_line2')} className="input w-full" />
            <div className="grid grid-cols-3 gap-4">
              <input required placeholder="City*" value={form.city} onChange={update('city')} className="input col-span-1" />
              <input required placeholder="State*" value={form.state} onChange={update('state')} className="input col-span-1" />
              <input required placeholder="ZIP*" value={form.postal_code} onChange={update('postal_code')} className="input col-span-1" />
            </div>
            {askHandoff && <HandoffPicker value={handoff} onChange={setHandoff} />}
          </div>
        )}

        <textarea placeholder="Order notes (optional)" value={form.notes} onChange={update('notes')} className="input w-full" rows={3} />
        {promoCodesActive && (
          <input
            placeholder="Promo code (optional)"
            value={promoCode}
            onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
            className="input w-full uppercase"
            autoComplete="off"
            maxLength={40}
            aria-label="Promo code"
          />
        )}
        {rewardCode && (
          <p className="text-app-faint text-xs">
            Reward <span className="text-highlight">{rewardCode}</span>{' '}
            {rewardCents > 0
              ? `applies a ${formatPrice(rewardCents)} discount if this phone number matches your rewards account.`
              : discountCents > 0 && eligibleCents === 0
                ? "can't be used on deals, so it stays in your account for next time."
                : 'will apply if this phone number matches your rewards account.'}
          </p>
        )}

        {error && <p className="text-danger text-sm">{error}</p>}
        {redirectNotice && <p className="text-highlight text-sm">{redirectNotice}</p>}

        <button type="submit" disabled={submitting || !!mismatch || !orderType || closedNoPreorder || cannotOrderNow || (preorderOn && when.mode === 'later' && !when.at)} className="btn-primary w-full justify-center !flex disabled:opacity-50">
          {submitting
            ? 'Starting checkout…'
            : mismatch
              ? 'Choose your store above'
            : closedNoPreorder
              ? 'Closed now'
              : !orderType
              ? 'Choose Pickup or Delivery above'
              : cannotOrderNow
                ? (storeStatus.paused ? 'Not taking orders right now' : 'Choose a pickup time above')
                : orderType === 'delivery'
                  ? `Continue — ${formatPrice(payCents)} + delivery${isPreorder ? ` · ${whenShort(when.at)}` : ''}`
                  : `Pay ${formatPrice(payCents)}${isPreorder ? ` · Pickup ${whenShort(when.at)}` : ' with Clover'}`}
        </button>
        {isPreorder && (
          <p className="text-app-soft text-sm text-center">
            {orderType === 'delivery' ? `Your order will be delivered on ${whenLong(when.at).replace(' at ', ' around ')}.` : `Your order will be ready for pickup on ${whenLong(when.at)}.`}
          </p>
        )}
        <p className="text-app-faint text-xs text-center">You&rsquo;ll be redirected to Clover&rsquo;s secure checkout to complete payment.</p>
      </form>
    </div>
  );
}
