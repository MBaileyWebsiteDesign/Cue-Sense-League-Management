// Run with: node --test test/   (from the server folder).
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerVenueMenuRoutes, offerState, itemStatus } from '../src/routes/venueMenu.js';

function harness() {
  const handlers = {};
  const reg = (m) => (p, ...fns) => { handlers[`${m} ${p}`] = fns[fns.length - 1]; };
  const db = { venues: [{ id: 'v1', name: 'Top Spin' }, { id: 'v2', name: 'Other' }] };
  const audit = [];
  let n = 0;
  registerVenueMenuRoutes({ get: reg('get'), post: reg('post') }, {
    requireVenueManager: () => {},
    assertVenueAccess: (req, v) => { if (v.id !== 'v1') { const e = new Error('no'); e.status = 403; throw e; } },
    readDb: () => db, writeDb: () => {}, uuid: () => `m${++n}`, recordAudit: (d, a) => audit.push(a),
    asyncRoute: (fn) => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } },
    now: () => Date.parse('2026-12-05T12:00:00Z'),
  });
  const call = (method, path, { body = {}, query = {}, params = {} } = {}) => {
    let out; let error;
    handlers[`${method} ${path}`]({ body: { venueId: 'v1', ...body }, query, params, adminSession: { label: 'Boss' } }, { json(b) { out = b; }, setHeader() {} }, (e) => { error = e; });
    return { out, error };
  };
  const add = (body) => call('post', '/api/venue-manager/menu/items', { body: { name: 'Lager', kind: 'drink', price: '4.50', ...body } });
  const publish = () => call('post', '/api/venue-manager/menu/settings', { body: { published: true } });
  const web = (venueId = 'v1') => call('get', '/api/website/venues/:venueId/menu', { params: { venueId } });
  const stock = (id, body) => call('post', '/api/venue-manager/menu/items/:id/stock', { body, params: { id } });
  return { db, audit, call, add, publish, web, stock };
}

test('status follows the count, the low level and the sold-out switch', () => {
  assert.equal(itemStatus({ stock: null }), 'available');
  assert.equal(itemStatus({ stock: 10, lowAt: 5 }), 'available');
  assert.equal(itemStatus({ stock: 5, lowAt: 5 }), 'low');
  assert.equal(itemStatus({ stock: 0, lowAt: null }), 'sold_out');
  assert.equal(itemStatus({ stock: 20, soldOut: true }), 'sold_out');
});

test('offer dates are inclusive', () => {
  const o = { active: true, startDate: '2026-12-05', endDate: '2026-12-05' };
  assert.equal(offerState(o, '2026-12-04'), 'scheduled');
  assert.equal(offerState(o, '2026-12-05'), 'live');
  assert.equal(offerState(o, '2026-12-06'), 'ended');
  assert.equal(offerState({ ...o, active: false }, '2026-12-05'), 'off');
});

test('nothing is on the website until published, and quantities never are', () => {
  const h = harness();
  h.add({ stock: '37', lowAt: '5' });
  h.add({ name: 'Secret', showOnWebsite: false });
  assert.equal(h.web().error.status, 404);
  h.publish();
  const r = h.web().out;
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].price, 450);
  assert.equal(r.items[0].status, 'available');
  assert.equal('stock' in r.items[0], false);
  assert.equal('lowAt' in r.items[0], false);
  assert.equal(h.web('v2').error.status, 404);
});

test('stock steps never go below zero, and editing leaves the count alone', () => {
  const h = harness();
  const id = h.add({ stock: '2' }).out.items[0].id;
  h.stock(id, { delta: -5 });
  assert.equal(h.db.venueMenus.v1.items[0].stock, 0);
  h.stock(id, { delta: 12 });
  h.call('post', '/api/venue-manager/menu/items/:id', { params: { id }, body: { name: 'Lager', kind: 'drink', price: '5' } });
  assert.equal(h.db.venueMenus.v1.items[0].stock, 12);
  assert.equal(h.db.venueMenus.v1.items[0].price, 500);
  assert.ok(h.audit.some((a) => a.action === 'venue.menuPrice'));
});

test('a live single-item offer shows its price; ended offers do not', () => {
  const h = harness();
  const id = h.add({}).out.items[0].id;
  const offer = (body) => h.call('post', '/api/venue-manager/menu/offers', { body: { title: 'Deal', price: '3', itemIds: [id], ...body } });
  offer({ endDate: '2026-12-01' });
  h.publish();
  assert.equal(h.web().out.offers.length, 0);
  assert.equal(h.web().out.items[0].offerPrice, null);
  offer({ startDate: '2026-12-01', endDate: '2026-12-31' });
  assert.equal(h.web().out.offers.length, 1);
  assert.equal(h.web().out.items[0].offerPrice, 300);
  h.call('post', '/api/venue-manager/menu/items/:id/delete', { params: { id } });
  assert.equal(h.web().out.offers.length, 0);
});

test('bad input and other venues are refused', () => {
  const h = harness();
  assert.equal(h.add({ price: 'free' }).error.status, 400);
  assert.equal(h.add({ price: '' }).error.status, 400);
  assert.equal(h.add({ kind: 'x' }).error.status, 400);
  assert.equal(h.add({ stock: '-1' }).error.status, 400);
  assert.equal(h.add({ venueId: 'v2' }).error.status, 403);
  assert.equal(h.call('post', '/api/venue-manager/menu/offers', { body: { title: 'D', startDate: '2026-02-30' } }).error.status, 400);
});
