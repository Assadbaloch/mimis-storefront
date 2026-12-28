'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useCart } from '@/lib/cart';
import { useLocation } from '@/lib/location';
import { getSupabasePublicClient } from '@/lib/supabaseClient';

// 2026-12-28: a basket built at one store, with the other store selected.
//
// Each restaurant is its own Clover account, so the same pizza has a different
// clover_item_id at each. The store switcher empties the basket for that
// reason, but the two can still end up apart (the chat's store buttons did not
// empty it, and two open tabs share one basket). The server then refused the
// order with "<pizza> is no longer on the menu at Warren", which is not true
// and gives the customer no way forward.
//
// This asks the menu which store each line belongs to and offers the way out.
// If the menu can't be read it stays silent: the server still checks the order.

// Pure, so it can be tested: which lines belong to another store?
export function basketMismatch(items, rows, location) {
  if (!items.length || !Array.isArray(rows)) return null;
  const storesOf = new Map();
  for (const r of rows) {
    if (!storesOf.has(r.clover_item_id)) storesOf.set(r.clover_item_id, new Set());
    storesOf.get(r.clover_item_id).add(r.location);
  }
  const foreign = items.filter((i) => {
    const s = storesOf.get(i.clover_item_id);
    return s && !s.has(location);
  });
  if (!foreign.length) return null;
  const from = [...storesOf.get(foreign[0].clover_item_id)][0];
  const allThere = items.every((i) => storesOf.get(i.clover_item_id)?.has(from));
  return { from, allThere, keys: foreign.map((i) => i._key), names: foreign.map((i) => i.name) };
}

export function useBasketMismatch() {
  const { items } = useCart();
  const { location, hydrated } = useLocation();
  const [rows, setRows] = useState(null);
  const idKey = [...new Set(items.map((i) => i.clover_item_id).filter(Boolean))].sort().join(',');

  useEffect(() => {
    if (!idKey) { setRows(null); return undefined; }
    let cancelled = false;
    getSupabasePublicClient()
      .from('menu_items')
      .select('clover_item_id, location')
      .in('clover_item_id', idKey.split(','))
      .eq('available', true)
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) { console.error('basket store check', error.message); setRows(null); return; }
        setRows(data);
      });
    return () => { cancelled = true; };
  }, [idKey]);

  return hydrated ? basketMismatch(items, rows, location) : null;
}

export default function BasketStoreNotice({ mismatch }) {
  const { removeItem } = useCart();
  const { location, setLocation } = useLocation();
  const router = useRouter();
  if (!mismatch) return null;
  const { from, allThere, keys, names } = mismatch;

  return (
    <div role="alert" className="rounded-app border border-highlight-line bg-highlight-wash p-4 mb-6 text-left">
      <p className="text-app font-semibold">
        {allThere ? `This basket is from our ${from} store` : `Some items are from our ${from} store`}
      </p>
      <p className="text-app-soft text-sm mt-1">
        {allThere
          ? `You have ${location} selected. Each store makes its own orders, so please choose where to order from.`
          : `You have ${location} selected, so these can’t be included: ${names.join(', ')}.`}
      </p>
      <div className="flex flex-wrap gap-3 mt-3">
        {allThere && (
          // Same basket, right store: deliberately does not empty it.
          <button type="button" className="btn-primary !px-5 !py-2 !text-[12px]"
            onClick={() => { setLocation(from); router.refresh(); }}>
            Order from {from}
          </button>
        )}
        <button type="button" className="text-highlight underline text-sm py-2"
          onClick={() => {
            keys.forEach((k) => removeItem(k));
            if (allThere) router.push('/menu');
          }}>
          {allThere ? `Start a new basket at ${location}` : 'Remove these items'}
        </button>
      </div>
    </div>
  );
}
