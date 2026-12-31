'use client';
import { useEffect, useState } from 'react';
import { getSupabasePublicClient } from '@/lib/supabaseClient';

// How a delivery is handed over (2026-12-31): "Leave it at my door" (the driver
// takes a photo) or "Hand it to me" (the driver asks for a PIN, shown on the
// order page). Nothing is pre-selected. The question only appears when
// mimis.delivery_handoff_choice() says so; any doubt -> not asked, and the
// delivery is booked with a photo as before.
export function useHandoffChoice(enabled) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    getSupabasePublicClient().rpc('delivery_handoff_choice').then(({ data, error }) => {
      if (cancelled) return;
      if (error) console.error('delivery_handoff_choice', error.message);
      setOn(data === true);
    });
    return () => { cancelled = true; };
  }, [enabled]);
  return on;
}

const OPTIONS = [
  { key: 'door', title: 'Leave it at my door', sub: 'The driver takes a photo' },
  { key: 'hand', title: 'Hand it to me', sub: 'You give the driver a PIN' },
];

export default function HandoffPicker({ value, onChange }) {
  return (
    <fieldset>
      <legend className="text-app font-semibold text-sm mb-2">How should the driver give you your order?*</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {OPTIONS.map((o) => (
          <label key={o.key} className={`flex items-start gap-3 cursor-pointer rounded-app-sm border p-4 ${value === o.key ? 'border-highlight bg-highlight-wash' : 'border-line bg-surface'}`}>
            <input type="radio" name="handoff" value={o.key} checked={value === o.key} onChange={() => onChange(o.key)} className="mt-1" />
            <span>
              <span className="block text-app font-semibold text-sm">{o.title}</span>
              <span className="block text-app-soft text-xs mt-0.5">{o.sub}</span>
            </span>
          </label>
        ))}
      </div>
      {value === 'hand' && (
        <p className="text-app-soft text-xs mt-2" role="status">
          Your PIN shows on your order page after you pay. Add your real email above and we&rsquo;ll email it to you too.
        </p>
      )}
    </fieldset>
  );
}
