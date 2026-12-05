// Venue food, drink, stock and offers (Matt, 2026-12-05). Managed on the Venue
// Summary page (/venue-manager/summary) by Venue Managers and Overall Admins
// only - these routes are deliberately not in BAR_STAFF_ROUTES.
//
// The venue's own website reads GET /api/website/venues/:venueId/menu (or embeds
// the /public/venues/:venueId/menu page). That feed never includes stock
// quantities, only Available / Low stock / Sold out, and is empty until the
// venue switches "Show on website" on. The path is not under /api/public/ on
// purpose: the service worker serves that prefix from cache first, and this
// feed has to be current.
//
// Data: db.venueMenus = { [venueId]: { published, items: [], offers: [], updatedAt } }
// Prices are whole pence. stock null = not counted.
import { ApiError } from '../errors.js';

export const MENU_KINDS = ['food', 'drink', 'other'];
export const MENU_LIMITS = { items: 500, offers: 100, stock: 100000, pence: 1000000 };

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function parsePence(v, label, required) {
  const raw = String(v == null ? '' : v).trim().replace(/^£/, '');
  if (!raw) {
    if (required) throw new ApiError(400, `${label} is required.`);
    return null;
  }
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new ApiError(400, `${label} must be an amount in pounds, for example 4.50.`);
  const pence = Math.round(Number(raw) * 100);
  if (pence > MENU_LIMITS.pence) throw new ApiError(400, `${label} is too high.`);
  return pence;
}

function parseCount(v, label) {
  const raw = String(v == null ? '' : v).trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw) || Number(raw) > MENU_LIMITS.stock) {
    throw new ApiError(400, `${label} must be a whole number from 0 to ${MENU_LIMITS.stock}.`);
  }
  return Number(raw);
}

function parseDate(v, label) {
  const raw = String(v == null ? '' : v).trim();
  if (!raw) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw new ApiError(400, `${label} is not a valid date.`);
  }
  return raw;
}

export function itemStatus(item) {
  if (item.soldOut || item.stock === 0) return 'sold_out';
  if (item.stock != null && item.lowAt != null && item.stock <= item.lowAt) return 'low';
  return 'available';
}

export const ukDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

// Both dates are inclusive, UK calendar days.
export function offerState(offer, today) {
  if (!offer.active) return 'off';
  if (offer.endDate && offer.endDate < today) return 'ended';
  if (offer.startDate && offer.startDate > today) return 'scheduled';
  return 'live';
}

function readItem(body) {
  const name = str(body.name, 80);
  if (!name) throw new ApiError(400, 'Please give the item a name.');
  if (!MENU_KINDS.includes(body.kind)) throw new ApiError(400, 'Choose Food, Drink or Other.');
  return {
    name,
    kind: body.kind,
    section: str(body.section, 40),
    description: str(body.description, 300),
    price: parsePence(body.price, 'Price', true),
    lowAt: parseCount(body.lowAt, 'Low stock warning'),
    showOnWebsite: body.showOnWebsite !== false,
  };
}

function readOffer(body, menu) {
  const title = str(body.title, 80);
  if (!title) throw new ApiError(400, 'Please give the offer a title.');
  const startDate = parseDate(body.startDate, 'Start date');
  const endDate = parseDate(body.endDate, 'End date');
  if (startDate && endDate && endDate < startDate) throw new ApiError(400, 'The end date is before the start date.');
  const known = new Set(menu.items.map((i) => i.id));
  const itemIds = Array.isArray(body.itemIds) ? [...new Set(body.itemIds.filter((id) => known.has(id)))].slice(0, 50) : [];
  return {
    title,
    description: str(body.description, 300),
    price: parsePence(body.price, 'Offer price', false),
    itemIds,
    startDate,
    endDate,
    active: body.active !== false,
  };
}

export function publicMenu(venue, menu, nowMs) {
  const today = ukDate(nowMs);
  const items = menu.items.filter((i) => i.showOnWebsite);
  const byId = new Map(items.map((i) => [i.id, i]));
  const offers = menu.offers.filter((o) => offerState(o, today) === 'live').map((o) => ({
    id: o.id,
    title: o.title,
    description: o.description,
    price: o.price,
    endDate: o.endDate,
    items: o.itemIds.map((id) => byId.get(id)).filter(Boolean).map((i) => ({ id: i.id, name: i.name, price: i.price, status: itemStatus(i) })),
  }));
  // An offer price on exactly one item also shows against that item (lowest wins).
  const deal = new Map();
  for (const o of menu.offers) {
    if (offerState(o, today) !== 'live' || o.price == null || o.itemIds.length !== 1) continue;
    const i = byId.get(o.itemIds[0]);
    if (i && o.price < i.price && (!deal.has(i.id) || o.price < deal.get(i.id))) deal.set(i.id, o.price);
  }
  return {
    venueName: venue.name,
    currency: 'GBP',
    generatedAt: new Date(nowMs).toISOString(),
    offers,
    items: items
      .map((i) => ({ id: i.id, name: i.name, kind: i.kind, section: i.section, description: i.description, price: i.price, offerPrice: deal.has(i.id) ? deal.get(i.id) : null, status: itemStatus(i) }))
      .sort((a, b) => MENU_KINDS.indexOf(a.kind) - MENU_KINDS.indexOf(b.kind) || a.section.localeCompare(b.section) || a.name.localeCompare(b.name)),
  };
}

export function registerVenueMenuRoutes(app, {
  requireVenueManager, assertVenueAccess, readDb, writeDb, asyncRoute, uuid, recordAudit, now: clock = () => Date.now(),
}) {
  const emptyMenu = () => ({ published: false, items: [], offers: [], updatedAt: null });

  function load(req, venueId) {
    const db = readDb();
    const venue = db.venues.find((v) => v.id === venueId);
    if (!venue) throw new ApiError(404, 'Venue not found');
    assertVenueAccess(req, venue);
    const menu = (db.venueMenus && db.venueMenus[venue.id]) || emptyMenu();
    return { db, venue, menu };
  }

  function view(menu) {
    const today = ukDate(clock());
    return {
      published: menu.published,
      updatedAt: menu.updatedAt,
      items: menu.items.map((i) => ({ ...i, status: itemStatus(i) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      offers: menu.offers.map((o) => ({ ...o, state: offerState(o, today) })),
    };
  }

  function save(req, res, { db, venue, menu }, audit) {
    menu.updatedAt = new Date(clock()).toISOString();
    if (!db.venueMenus) db.venueMenus = {};
    db.venueMenus[venue.id] = menu;
    if (audit) {
      recordAudit(db, { actor: req.adminSession.label, action: audit[0], targetType: 'venue', targetId: venue.id, details: `${venue.name}: ${audit[1]}` });
    }
    writeDb(db);
    res.json(view(menu));
  }

  const find = (list, id, what) => {
    const x = list.find((e) => e.id === id);
    if (!x) throw new ApiError(404, `That ${what} was not found - it may have been deleted.`);
    return x;
  };
  const money = (p) => (p == null ? 'none' : `£${(p / 100).toFixed(2)}`);
  const route = (method, path, handler) => app[method](path, requireVenueManager, asyncRoute((req, res) => {
    const ctx = load(req, method === 'get' ? req.query.venueId : (req.body || {}).venueId);
    handler(req, res, ctx, req.body || {});
  }));

  route('get', '/api/venue-manager/menu', (req, res, { menu }) => res.json(view(menu)));

  route('post', '/api/venue-manager/menu/settings', (req, res, ctx, body) => {
    if (typeof body.published !== 'boolean') throw new ApiError(400, 'published must be true or false');
    ctx.menu.published = body.published;
    save(req, res, ctx, ['venue.menuPublish', body.published ? 'switched the website menu on' : 'switched the website menu off']);
  });

  route('post', '/api/venue-manager/menu/items', (req, res, ctx, body) => {
    if (ctx.menu.items.length >= MENU_LIMITS.items) throw new ApiError(400, `A venue can have up to ${MENU_LIMITS.items} items.`);
    const item = { id: uuid(), ...readItem(body), stock: parseCount(body.stock, 'Stock'), soldOut: false };
    ctx.menu.items.push(item);
    save(req, res, ctx, ['venue.menuItemAdd', `added "${item.name}" at ${money(item.price)}`]);
  });

  // Editing details only changes stock when "stock" is sent, so saving a price
  // cannot overwrite a count a colleague has just changed.
  route('post', '/api/venue-manager/menu/items/:id', (req, res, ctx, body) => {
    const item = find(ctx.menu.items, req.params.id, 'item');
    const next = readItem(body);
    if (body.stock !== undefined) next.stock = parseCount(body.stock, 'Stock');
    const audit = next.price !== item.price ? ['venue.menuPrice', `"${next.name}" price ${money(item.price)} to ${money(next.price)}`] : null;
    Object.assign(item, next);
    save(req, res, ctx, audit);
  });

  // { delta } adds to the count as it is on the server now; { soldOut } is the manual switch.
  route('post', '/api/venue-manager/menu/items/:id/stock', (req, res, ctx, body) => {
    const item = find(ctx.menu.items, req.params.id, 'item');
    if (body.delta !== undefined) {
      if (!Number.isInteger(body.delta) || Math.abs(body.delta) > MENU_LIMITS.stock) throw new ApiError(400, 'delta must be a whole number');
      if (item.stock == null) throw new ApiError(400, 'This item has no stock count. Use Edit to add one.');
      item.stock = Math.min(MENU_LIMITS.stock, Math.max(0, item.stock + body.delta));
    } else if (typeof body.soldOut === 'boolean') {
      item.soldOut = body.soldOut;
    } else {
      throw new ApiError(400, 'delta or soldOut is required');
    }
    save(req, res, ctx);
  });

  route('post', '/api/venue-manager/menu/items/:id/delete', (req, res, ctx) => {
    const item = find(ctx.menu.items, req.params.id, 'item');
    ctx.menu.items = ctx.menu.items.filter((i) => i.id !== item.id);
    // An offer that was only about this item is switched off rather than left
    // advertising a price against nothing.
    for (const o of ctx.menu.offers) {
      if (!o.itemIds.includes(item.id)) continue;
      o.itemIds = o.itemIds.filter((id) => id !== item.id);
      if (!o.itemIds.length) o.active = false;
    }
    save(req, res, ctx, ['venue.menuItemDelete', `deleted "${item.name}"`]);
  });

  route('post', '/api/venue-manager/menu/offers', (req, res, ctx, body) => {
    if (ctx.menu.offers.length >= MENU_LIMITS.offers) throw new ApiError(400, `A venue can have up to ${MENU_LIMITS.offers} offers. Delete an old one first.`);
    const offer = { id: uuid(), ...readOffer(body, ctx.menu) };
    ctx.menu.offers.push(offer);
    save(req, res, ctx, ['venue.menuOfferAdd', `added offer "${offer.title}"`]);
  });

  route('post', '/api/venue-manager/menu/offers/:id', (req, res, ctx, body) => {
    const offer = find(ctx.menu.offers, req.params.id, 'offer');
    Object.assign(offer, readOffer(body, ctx.menu));
    save(req, res, ctx, ['venue.menuOfferEdit', `changed offer "${offer.title}"`]);
  });

  route('post', '/api/venue-manager/menu/offers/:id/delete', (req, res, ctx) => {
    const offer = find(ctx.menu.offers, req.params.id, 'offer');
    ctx.menu.offers = ctx.menu.offers.filter((o) => o.id !== offer.id);
    save(req, res, ctx, ['venue.menuOfferDelete', `deleted offer "${offer.title}"`]);
  });

  app.get('/api/website/venues/:venueId/menu', asyncRoute((req, res) => {
    const db = readDb();
    const venue = db.venues.find((v) => v.id === req.params.venueId);
    const menu = venue && db.venueMenus && db.venueMenus[venue.id];
    res.setHeader('Cache-Control', 'no-store');
    if (!menu || !menu.published) throw new ApiError(404, 'This menu is not available.');
    res.json(publicMenu(venue, menu, clock()));
  }));
}
