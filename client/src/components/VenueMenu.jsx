import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import './venueMenu.css';

// Venue Summary "Food, drink & offers" card (Matt, 2026-12-05): items, prices,
// stock counts, special offers and the website switch. Venue Managers and
// Overall Admins only. Server: server/src/routes/venueMenu.js.
const KINDS = [['food', 'Food'], ['drink', 'Drinks'], ['other', 'Other']];
const KIND_LABEL = { food: 'Food', drink: 'Drink', other: 'Other' };
const STATUS_LABEL = { available: 'Available', low: 'Low stock', sold_out: 'Sold out' };
const STATE_LABEL = { live: 'Live now', scheduled: 'Scheduled', ended: 'Ended', off: 'Switched off' };
const PAGE = 10;
const money = (p) => `£${(p / 100).toFixed(2)}`;
const pounds = (p) => (p == null ? '' : (p / 100).toFixed(2));
const day = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const REFRESH_MS = 30000;

function ItemForm({ item, sections, busy, onSave, onCancel }) {
  const [f, setF] = useState(() => ({
    name: item ? item.name : '', kind: item ? item.kind : 'drink', section: item ? item.section : '',
    description: item ? item.description : '', price: item ? pounds(item.price) : '',
    stock: item && item.stock != null ? String(item.stock) : '', lowAt: item && item.lowAt != null ? String(item.lowAt) : '',
    showOnWebsite: item ? item.showOnWebsite : true,
  }));
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const submit = (e) => {
    e.preventDefault();
    const body = { ...f };
    // Leave the live count alone unless the stock box was actually changed.
    if (item && f.stock === (item.stock != null ? String(item.stock) : '')) delete body.stock;
    onSave(body);
  };
  return (
    <form className="vmn-form" onSubmit={submit}>
      <strong>{item ? `Edit ${item.name}` : 'New item'}</strong>
      <label>Name<input value={f.name} onChange={set('name')} maxLength={80} required /></label>
      <div className="vmn-two">
        <label>Type
          <select value={f.kind} onChange={set('kind')}>
            <option value="food">Food</option><option value="drink">Drink</option><option value="other">Other</option>
          </select>
        </label>
        <label>Group (optional)<input value={f.section} onChange={set('section')} maxLength={40} list="vmn-sections" placeholder="e.g. Draught, Snacks" /></label>
        <datalist id="vmn-sections">{sections.map((s) => <option key={s} value={s} />)}</datalist>
      </div>
      <label>Description (optional)<textarea value={f.description} onChange={set('description')} maxLength={300} rows={2} /></label>
      <div className="vmn-three">
        <label>Price (£)<input value={f.price} onChange={set('price')} inputMode="decimal" required /></label>
        <label>Stock<input value={f.stock} onChange={set('stock')} inputMode="numeric" placeholder="Not counted" /></label>
        <label>Low at<input value={f.lowAt} onChange={set('lowAt')} inputMode="numeric" placeholder="Off" /></label>
      </div>
      <label className="vmn-check"><input type="checkbox" checked={f.showOnWebsite} onChange={set('showOnWebsite')} />Show on website</label>
      <div className="vmn-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save item'}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function OfferForm({ offer, items, busy, onSave, onCancel }) {
  const [f, setF] = useState(() => ({
    title: offer ? offer.title : '', description: offer ? offer.description : '', price: offer ? pounds(offer.price) : '',
    startDate: (offer && offer.startDate) || '', endDate: (offer && offer.endDate) || '',
    active: offer ? offer.active : true, itemIds: offer ? offer.itemIds : [],
  }));
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const toggle = (id) => setF((x) => ({ ...x, itemIds: x.itemIds.includes(id) ? x.itemIds.filter((i) => i !== id) : [...x.itemIds, id] }));
  return (
    <form className="vmn-form" onSubmit={(e) => { e.preventDefault(); onSave(f); }}>
      <strong>{offer ? `Edit ${offer.title}` : 'New offer'}</strong>
      <label>Title<input value={f.title} onChange={set('title')} maxLength={80} required placeholder="e.g. Friday pizza and pint" /></label>
      <label>Details (optional)<textarea value={f.description} onChange={set('description')} maxLength={300} rows={2} /></label>
      <label>Offer price (£, optional)<input value={f.price} onChange={set('price')} inputMode="decimal" /></label>
      <div className="vmn-two">
        <label>Starts (optional)<input type="date" value={f.startDate} onChange={set('startDate')} /></label>
        <label>Ends (optional)<input type="date" value={f.endDate} onChange={set('endDate')} /></label>
      </div>
      {items.length > 0 && (
        <fieldset className="vmn-pick">
          <legend>Items in this offer (optional)</legend>
          {items.map((i) => (
            <label key={i.id} className="vmn-check"><input type="checkbox" checked={f.itemIds.includes(i.id)} onChange={() => toggle(i.id)} />{i.name} ({money(i.price)})</label>
          ))}
        </fieldset>
      )}
      <label className="vmn-check"><input type="checkbox" checked={f.active} onChange={set('active')} />Offer switched on</label>
      <div className="vmn-actions">
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save offer'}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export default function VenueMenu({ venueId }) {
  const [menu, setMenu] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('items');
  const [kind, setKind] = useState('');
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [editing, setEditing] = useState(null); // null, 'new' or an id
  const [armed, setArmed] = useState(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  const writes = useRef(0);

  useEffect(() => {
    let live = true;
    const load = () => {
      const before = writes.current;
      Promise.resolve().then(() => api.getVenueMenu(venueId))
        // A reply that started before a change was saved would put the old count back.
        .then((m) => { if (live && before === writes.current) setMenu(m); })
        .catch((e) => { if (live) setError(e.message); });
    };
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [venueId]);

  const run = async (fn, after) => {
    setError(''); setBusy(true);
    writes.current += 1;
    try {
      const m = await fn();
      writes.current += 1;
      setMenu(m); setArmed(null);
      if (after) after();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const confirmDelete = (id, fn) => { if (armed !== id) { setArmed(id); return; } run(fn); };
  const copy = (what, text) => {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => setCopied(what)).catch(() => {});
  };

  const head = (
    <div className="vm-bk-band"><span className="vm-bk-band-title"><h2>Food, drink &amp; offers</h2></span></div>
  );
  if (!menu) {
    return <section className="card sx-card vm-panel">{head}<div className="vm-panel-body">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div></section>;
  }

  const sections = [...new Set(menu.items.map((i) => i.section).filter(Boolean))].sort();
  const q = search.trim().toLowerCase();
  const list = menu.items.filter((i) => (!kind || (kind === 'attention' ? i.status !== 'available' : i.kind === kind))
    && (!q || `${i.name} ${i.section}`.toLowerCase().includes(q)));
  const attention = menu.items.filter((i) => i.status !== 'available').length;
  const nameOf = (id) => (menu.items.find((i) => i.id === id) || {}).name;
  const pageUrl = `${window.location.origin}/public/venues/${venueId}/menu`;
  const feedUrl = `${window.location.origin}/api/website/venues/${venueId}/menu`;
  const embed = `<iframe src="${pageUrl}" title="Food, drink and offers" style="width:100%;height:900px;border:0"></iframe>`;
  const switchTab = (t) => { setTab(t); setEditing(null); setArmed(null); setError(''); };

  return (
    <section className="card sx-card vm-panel">
      {head}
      <div className="vm-panel-body">
        <div className="vmn-tabs" role="tablist">
          {[['items', `Items (${menu.items.length})`], ['offers', `Offers (${menu.offers.length})`], ['website', menu.published ? 'Website: on' : 'Website: off']].map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'btn btn-primary' : 'btn'} onClick={() => switchTab(k)}>{l}</button>
          ))}
        </div>
        {error && <p className="error">{error}</p>}

        {tab === 'items' && (
          <>
            {editing === 'new'
              ? <ItemForm sections={sections} busy={busy} onCancel={() => setEditing(null)} onSave={(b) => run(() => api.addVenueMenuItem(venueId, b), () => setEditing(null))} />
              : <button type="button" className="btn vmn-add" onClick={() => setEditing('new')}>+ Add item</button>}
            {menu.items.length > 0 && (
              <>
                <input type="search" placeholder="Search items" value={search} onChange={(e) => { setSearch(e.target.value); setShown(PAGE); }} aria-label="Search items" />
                <div className="vmn-filters">
                  {[['', 'All'], ...KINDS, ['attention', `Low / sold out (${attention})`]].map(([k, l]) => (
                    <button key={k || 'all'} type="button" className={kind === k ? 'btn btn-primary' : 'btn'} onClick={() => { setKind(k); setShown(PAGE); }}>{l}</button>
                  ))}
                </div>
              </>
            )}
            {list.length === 0 && <p className="muted">{menu.items.length === 0 ? 'No items yet.' : 'No items match.'}</p>}
            {list.slice(0, shown).map((i) => (editing === i.id ? (
              <ItemForm key={i.id} item={i} sections={sections} busy={busy} onCancel={() => setEditing(null)} onSave={(b) => run(() => api.updateVenueMenuItem(venueId, i.id, b), () => setEditing(null))} />
            ) : (
              <div key={i.id} className="vmn-row">
                <div className="vmn-row-top">
                  <span className="vmn-name"><strong>{i.name}</strong><span className="muted vm-small">{KIND_LABEL[i.kind]}{i.section ? ` · ${i.section}` : ''}{i.showOnWebsite ? '' : ' · hidden from website'}</span></span>
                  <span className="vmn-price">{money(i.price)}</span>
                </div>
                <div className="vmn-stock">
                  <span className={`vmn-chip vmn-${i.status}`}>{STATUS_LABEL[i.status]}</span>
                  {i.stock != null ? (
                    <span className="vmn-count">
                      <button type="button" className="btn" disabled={busy || i.stock === 0} aria-label={`Take one ${i.name} off stock`} onClick={() => run(() => api.setVenueMenuStock(venueId, i.id, { delta: -1 }))}>−</button>
                      <span aria-label="In stock">{i.stock}</span>
                      <button type="button" className="btn" disabled={busy} aria-label={`Add one ${i.name} to stock`} onClick={() => run(() => api.setVenueMenuStock(venueId, i.id, { delta: 1 }))}>+</button>
                      <AddStock busy={busy} name={i.name} onAdd={(n) => run(() => api.setVenueMenuStock(venueId, i.id, { delta: n }))} />
                    </span>
                  ) : <span className="muted vm-small">Not counted</span>}
                </div>
                <div className="vmn-actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => run(() => api.setVenueMenuStock(venueId, i.id, { soldOut: !i.soldOut }))}>{i.soldOut ? 'Back on sale' : 'Mark sold out'}</button>
                  <button type="button" className="btn" onClick={() => { setEditing(i.id); setArmed(null); }}>Edit</button>
                  <button type="button" className={armed === i.id ? 'btn btn-danger' : 'btn'} disabled={busy} onClick={() => confirmDelete(i.id, () => api.deleteVenueMenuItem(venueId, i.id))}>{armed === i.id ? 'Tap again to delete' : 'Delete'}</button>
                </div>
              </div>
            )))}
            {list.length > shown && <button type="button" className="btn vmn-add" onClick={() => setShown((n) => n + PAGE)}>Show more ({list.length - shown} more)</button>}
          </>
        )}

        {tab === 'offers' && (
          <>
            {editing === 'new'
              ? <OfferForm items={menu.items} busy={busy} onCancel={() => setEditing(null)} onSave={(b) => run(() => api.addVenueMenuOffer(venueId, b), () => setEditing(null))} />
              : <button type="button" className="btn vmn-add" onClick={() => setEditing('new')}>+ Add offer</button>}
            {menu.offers.length === 0 && <p className="muted">No offers yet.</p>}
            {menu.offers.map((o) => (editing === o.id ? (
              <OfferForm key={o.id} offer={o} items={menu.items} busy={busy} onCancel={() => setEditing(null)} onSave={(b) => run(() => api.updateVenueMenuOffer(venueId, o.id, b), () => setEditing(null))} />
            ) : (
              <div key={o.id} className="vmn-row">
                <div className="vmn-row-top">
                  <span className="vmn-name"><strong>{o.title}</strong>{o.description && <span className="vm-small">{o.description}</span>}</span>
                  {o.price != null && <span className="vmn-price">{money(o.price)}</span>}
                </div>
                <div className="vmn-stock">
                  <span className={`vmn-chip vmn-${o.state}`}>{STATE_LABEL[o.state]}</span>
                  <span className="muted vm-small">{o.startDate ? `From ${day(o.startDate)}` : ''}{o.startDate && o.endDate ? ' ' : ''}{o.endDate ? `until ${day(o.endDate)}` : ''}</span>
                </div>
                {o.itemIds.length > 0 && <p className="muted vm-small" style={{ margin: 0 }}>{o.itemIds.map(nameOf).filter(Boolean).join(', ')}</p>}
                <div className="vmn-actions">
                  <button type="button" className="btn" onClick={() => { setEditing(o.id); setArmed(null); }}>Edit</button>
                  <button type="button" className={armed === o.id ? 'btn btn-danger' : 'btn'} disabled={busy} onClick={() => confirmDelete(o.id, () => api.deleteVenueMenuOffer(venueId, o.id))}>{armed === o.id ? 'Tap again to delete' : 'Delete'}</button>
                </div>
              </div>
            )))}
          </>
        )}

        {tab === 'website' && (
          <>
            <label className="vmn-check">
              <input type="checkbox" checked={menu.published} disabled={busy} onChange={(e) => { const on = e.target.checked; run(() => api.setVenueMenuPublished(venueId, on)); }} />
              Show on website
            </label>
            <p className="muted vm-small" style={{ margin: 0 }}>Customers see prices, live offers and Available, Low stock or Sold out. Stock numbers are never shown. Changes reach an open page within about 15 seconds.</p>
            {!menu.published && <p className="vm-small" style={{ margin: 0 }}>The page and feed below show nothing until this is ticked.</p>}
            <label>Page link<input readOnly value={pageUrl} onFocus={(e) => e.target.select()} /></label>
            <div className="vmn-actions">
              <button type="button" className="btn" onClick={() => copy('page', pageUrl)}>{copied === 'page' ? 'Copied' : 'Copy link'}</button>
              <a className="btn" href={pageUrl} target="_blank" rel="noreferrer">Open page</a>
            </div>
            <label>Embed code for the website<textarea readOnly rows={3} value={embed} onFocus={(e) => e.target.select()} /></label>
            <div className="vmn-actions"><button type="button" className="btn" onClick={() => copy('embed', embed)}>{copied === 'embed' ? 'Copied' : 'Copy embed code'}</button></div>
            <label>Data feed (for a web developer)<input readOnly value={feedUrl} onFocus={(e) => e.target.select()} /></label>
            <div className="vmn-actions"><button type="button" className="btn" onClick={() => copy('feed', feedUrl)}>{copied === 'feed' ? 'Copied' : 'Copy feed link'}</button></div>
          </>
        )}
      </div>
    </section>
  );
}

// "Add delivery": type how many came in and add them in one go.
function AddStock({ busy, name, onAdd }) {
  const [n, setN] = useState('');
  const ok = /^\d+$/.test(n) && Number(n) > 0 && Number(n) <= 100000;
  return (
    <form className="vmn-delivery" onSubmit={(e) => { e.preventDefault(); if (ok) { onAdd(Number(n)); setN(''); } }}>
      <input value={n} onChange={(e) => setN(e.target.value)} inputMode="numeric" placeholder="Qty" aria-label={`Quantity of ${name} to add`} />
      <button type="submit" className="btn" disabled={busy || !ok}>Add</button>
    </form>
  );
}
