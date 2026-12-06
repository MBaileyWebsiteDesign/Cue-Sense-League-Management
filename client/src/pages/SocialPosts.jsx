import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSetBreadcrumbs } from '../BreadcrumbContext.jsx';
import { api } from '../api.js';
import './socialPosts.css';

// Social posts (Matt, 2026-12-06): Top Spin's Venue Managers check and approve their Facebook and
// Instagram posts. The posts live in the MBailey Website Design admin centre; this page only talks to
// our own server (server/src/routes/socialPosts.js), which holds the key. Post words are always shown as
// plain text (React escapes them) and only http(s) addresses become links.

const TABS = [
  { key: 'pending', label: 'To check' },
  { key: 'upcoming', label: 'Scheduled' },
  { key: 'posted', label: 'Posted' },
  { key: 'closed', label: 'Not posting' },
];
const EMPTY = {
  pending: 'Nothing to check right now.',
  upcoming: 'Nothing is scheduled.',
  posted: 'Nothing has been posted yet.',
  closed: 'Nothing here.',
};
const CHANNEL_NAMES = { facebook: 'Facebook', instagram: 'Instagram' };
const LONDON = 'Europe/London';

// ---------- small helpers ----------
const ukToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: LONDON, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const channelName = (c) => CHANNEL_NAMES[c] || (c ? c.charAt(0).toUpperCase() + c.slice(1) : '');
const listWords = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

// "Tue 8 Dec" from a YYYY-MM-DD date (the planner's dates are UK calendar days).
function dateLabel(d) {
  if (!d) return '';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
      .formatToParts(new Date(`${d}T12:00:00Z`)).map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month}`;
}
const whenText = (p) => {
  if (p.postNow) return 'As soon as possible';
  if (p.date) return `${dateLabel(p.date)}${p.time ? ` at ${p.time}` : ''}`;
  return 'No date set yet';
};
const channelsOf = (p) => (p.channels.length ? p.channels : Object.keys(p.captions));
const channelText = (p) => listWords(channelsOf(p).map(channelName)) || 'your channels';
const isPast = (p) => !!p.date && p.date < ukToday();
const canDecide = (p) => p.tab === 'pending' && p.ready && !isPast(p);
const tagText = (t) => `#${String(t).replace(/^#+/, '')}`;
const safeHref = (u) => {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
  } catch { return ''; }
};
function friendly(err) {
  if (!err) return 'Something went wrong. Please try again.';
  if (err.isNetworkError) return "Couldn't reach Cue Sense. Check your connection and try again.";
  if (err.status === 403 && /manager access/i.test(err.message)) return "Social posts isn't available for your venue.";
  return err.message || 'Something went wrong. Please try again.';
}
const goesOut = (p) => (p.date
  ? `This will go out on ${channelText(p)} on ${dateLabel(p.date)}${p.time ? ` at ${p.time}` : ''}.`
  : `This will be approved for ${channelText(p)}. No date has been set on it yet.`);

// ---------- pieces ----------
function PostPhoto({ image }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  const box = useRef(null);

  useEffect(() => {
    if (near || !box.current) return undefined;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { setNear(true); io.disconnect(); } }, { rootMargin: '300px' });
    io.observe(box.current);
    return () => io.disconnect();
  }, [near]);

  useEffect(() => {
    if (!image || !near) return undefined;
    let url = '';
    let cancelled = false;
    api.getSocialPhoto(image.photo)
      .then((blob) => { if (cancelled) return; url = URL.createObjectURL(blob); setSrc(url); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [image, near]);

  if (!image) return <div className="sp-photo sp-photo-empty" ref={box}><span>No photo</span></div>;
  return (
    <div className="sp-photo" ref={box}>
      {src && <img src={src} alt={image.headline || image.name || 'Photo for this post'} />}
      {!src && <span className="muted">{failed ? 'Photo unavailable' : 'Loading photo…'}</span>}
    </div>
  );
}

function Modal({ title, onClose, busy, children, footer }) {
  const shell = useRef(null);
  const latest = useRef({ onClose, busy });
  latest.current = { onClose, busy };
  useEffect(() => {
    const previous = document.activeElement;
    document.body.classList.add('sp-modal-open');
    const first = shell.current && shell.current.querySelector('textarea, input, select, button:not([disabled])');
    if (first) first.focus();
    const onKey = (e) => {
      if (e.key === 'Escape' && !latest.current.busy) { latest.current.onClose(); return; }
      if (e.key !== 'Tab' || !shell.current) return;
      const items = [...shell.current.querySelectorAll('a[href], button:not([disabled]), textarea, input, select')];
      if (!items.length) return;
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      if (e.shiftKey && document.activeElement === firstEl) { e.preventDefault(); lastEl.focus(); }
      else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('sp-modal-open');
      if (previous && previous.focus) previous.focus();
    };
  }, []);
  return (
    <div className="sp-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="sp-modal" role="dialog" aria-modal="true" aria-labelledby="sp-modal-title" ref={shell}>
        <h2 id="sp-modal-title">{title}</h2>
        <div className="sp-modal-body">{children}</div>
        <div className="sp-modal-foot">{footer}</div>
      </div>
    </div>
  );
}

function ConfirmDialog({ title, children, confirmLabel, danger, busy, error, onConfirm, onClose }) {
  return (
    <Modal
      title={title}
      busy={busy}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn cs-btn-outline" disabled={busy} onClick={onClose}>Go back</button>
          <button type="button" className={`btn ${danger ? 'sp-btn-danger' : 'btn-brand-green'}`} disabled={busy} onClick={onConfirm}>{busy ? 'Working…' : confirmLabel}</button>
        </>
      )}
    >
      {children}
      {error && <p className="error" role="alert">{error}</p>}
    </Modal>
  );
}

function ReasonDialog({ title, intro, label, confirmLabel, danger, busy, error, onConfirm, onClose }) {
  const [value, setValue] = useState('');
  return (
    <Modal
      title={title}
      busy={busy}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn cs-btn-outline" disabled={busy} onClick={onClose}>Go back</button>
          <button type="button" className={`btn ${danger ? 'sp-btn-danger' : 'btn-brand-green'}`} disabled={busy} onClick={() => onConfirm(value.trim())}>{busy ? 'Working…' : confirmLabel}</button>
        </>
      )}
    >
      <p>{intro}</p>
      <label className="sp-field">
        <span>{label} <span className="muted">(optional)</span></span>
        <textarea rows={4} maxLength={1000} value={value} onChange={(e) => setValue(e.target.value)} disabled={busy} />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
    </Modal>
  );
}

function EditDialog({ post, limits, busy, error, onSave, onSaveApprove, onClose }) {
  const channels = channelsOf(post);
  const [captions, setCaptions] = useState(() => Object.fromEntries(channels.map((c) => [c, post.captions[c] || ''])));
  const [tags, setTags] = useState(() => post.hashtags.map(tagText).join(' '));
  const [date, setDate] = useState(post.date || '');
  const [time, setTime] = useState(post.time || '');
  const today = ukToday();
  const keepHash = post.hashtags.length > 0 && post.hashtags.every((t) => String(t).startsWith('#'));

  const parsedTags = useMemo(() => {
    const out = [];
    tags.split(/[\s,]+/).map((t) => t.replace(/^#+/, '').trim()).filter(Boolean).forEach((t) => { if (!out.includes(t)) out.push(t); });
    return out;
  }, [tags]);

  const problems = [];
  channels.forEach((c) => {
    const text = captions[c] || '';
    const limit = limits[c];
    if (!text.trim()) problems.push(`Add some words for ${channelName(c)}.`);
    else if (limit && text.length > limit) problems.push(`${channelName(c)} is ${text.length - limit} character${text.length - limit === 1 ? '' : 's'} over the ${limit} limit.`);
  });
  if (date && date < today) problems.push('That date has passed. Pick today or a later date.');
  if (time && !date) problems.push('Pick a date to go with the time.');
  if (parsedTags.length > 60) problems.push('Please use 60 hashtags or fewer.');

  const body = () => ({
    action: 'edit',
    captions: Object.fromEntries(channels.map((c) => [c, captions[c]])),
    hashtags: parsedTags.map((t) => (keepHash ? `#${t}` : t)),
    date: date || null,
    time: time || null,
  });

  return (
    <Modal
      title="Edit post"
      busy={busy}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn cs-btn-outline" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="btn cs-btn-outline" disabled={busy || problems.length > 0} onClick={() => onSave(body())}>{busy ? 'Working…' : 'Save'}</button>
          <button type="button" className="btn btn-brand-green" disabled={busy || problems.length > 0} onClick={() => onSaveApprove(body(), { ...post, date: date || null, time: time || null })}>Save and approve</button>
        </>
      )}
    >
      <p className="muted vm-small">Saving doesn't approve the post. Use Save and approve to do both.</p>
      {channels.map((c) => {
        const limit = limits[c];
        const length = (captions[c] || '').length;
        return (
          <label className="sp-field" key={c}>
            <span className="sp-field-head">
              <span>Words for {channelName(c)}</span>
              <span className={`sp-count${limit && length > limit ? ' is-over' : ''}`} aria-live="polite">{length.toLocaleString('en-GB')}{limit ? ` / ${limit.toLocaleString('en-GB')}` : ''}</span>
            </span>
            <textarea rows={6} value={captions[c]} disabled={busy} onChange={(e) => setCaptions((cur) => ({ ...cur, [c]: e.target.value }))} />
          </label>
        );
      })}
      <label className="sp-field">
        <span>Hashtags <span className="muted">(separate with spaces)</span></span>
        <input type="text" value={tags} disabled={busy} onChange={(e) => setTags(e.target.value)} autoCapitalize="none" autoCorrect="off" />
      </label>
      <div className="sp-row">
        <label className="sp-field">
          <span>Date <span className="muted">(UK)</span></span>
          <input type="date" value={date} min={today} disabled={busy} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="sp-field">
          <span>Time <span className="muted">(UK)</span></span>
          <input type="time" value={time} disabled={busy} onChange={(e) => setTime(e.target.value)} />
        </label>
      </div>
      {problems.length > 0 && (
        <ul className="error sp-problems" role="alert">{problems.map((t) => <li key={t}>{t}</li>)}</ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </Modal>
  );
}

function Words({ post }) {
  const chans = channelsOf(post);
  const texts = chans.map((c) => (post.captions[c] || '').trim());
  const same = texts.every((t) => t === texts[0]);
  if (!texts.some(Boolean)) return <p className="muted vm-small">No words on this post.</p>;
  if (same) return <p className="sp-words">{post.captions[chans[0]]}</p>;
  return (
    <div className="sp-words-by-channel">
      {chans.map((c) => (
        <div key={c}>
          <h4>{channelName(c)}</h4>
          <p className="sp-words">{post.captions[c]}</p>
        </div>
      ))}
    </div>
  );
}

function PostCard({ post, locked, onAction }) {
  const past = isPast(post);
  const decide = canDecide(post);
  const liveLinks = Object.entries(post.publish || {}).map(([c, p]) => [c, safeHref(p && p.url)]).filter(([, u]) => u);
  const single = safeHref(post.postUrl);
  const link = safeHref(post.link);
  const act = (kind) => () => onAction(kind, post);
  return (
    <article className={`card sp-card sp-tab-${post.tab}`}>
      <PostPhoto image={post.image} />
      <div className="sp-card-body">
        <div className="sp-meta">
          <span className={`sp-pill sp-pill-${post.tab}`}>{post.state || 'Post'}</span>
          {channelsOf(post).map((c) => <span key={c} className="ol-chip">{channelName(c)}</span>)}
        </div>
        <p className="sp-when"><strong>{whenText(post)}</strong> <span className="muted vm-small">UK time</span></p>
        <Words post={post} />
        {post.hashtags.length > 0 && <p className="sp-tags">{post.hashtags.map(tagText).join(' ')}</p>}
        {link && <p className="vm-small"><a href={link} target="_blank" rel="noopener noreferrer">Link in this post</a></p>}
        {post.tab === 'posted' && (liveLinks.length > 0 || single) && (
          <p className="vm-small sp-live">
            {liveLinks.length > 0
              ? liveLinks.map(([c, u]) => <a key={c} href={u} target="_blank" rel="noopener noreferrer">View on {channelName(c)}</a>)
              : <a href={single} target="_blank" rel="noopener noreferrer">View live post</a>}
          </p>
        )}
        {post.declinedReason && <p className="muted vm-small">Reason given: {post.declinedReason}</p>}
        {post.tab === 'pending' && !post.ready && <p className="muted vm-small">This post is being looked at, so there is nothing to do yet.</p>}
        {post.tab === 'pending' && post.ready && past && <p className="muted vm-small">The date for this post has passed, so it can't be approved or changed here.</p>}

        {decide && (
          <div className="sp-actions">
            <button type="button" className="btn btn-brand-green" disabled={locked} onClick={act('approve')}>Approve</button>
            <button type="button" className="btn cs-btn-outline" disabled={locked} onClick={act('now')}>Post now</button>
            <button type="button" className="btn cs-btn-outline" disabled={locked} onClick={act('edit')}>Edit</button>
            <button type="button" className="btn cs-btn-outline" disabled={locked} onClick={act('regenerate')}>Ask for a new version</button>
            <button type="button" className="btn sp-btn-danger-outline" disabled={locked} onClick={act('reject')}>Don't post</button>
          </div>
        )}
        {(post.tab === 'upcoming' || post.tab === 'posted') && (
          <div className="sp-actions">
            {post.deleteRequested
              ? <button type="button" className="btn cs-btn-outline" disabled={locked} onClick={act('keep')}>Keep post</button>
              : post.tab === 'upcoming'
                ? <button type="button" className="btn sp-btn-danger-outline" disabled={locked} onClick={act('cancel')}>Cancel post</button>
                : <button type="button" className="btn sp-btn-danger-outline" disabled={locked} onClick={act('delete')}>Delete post</button>}
          </div>
        )}
      </div>
    </article>
  );
}

// ---------- the page ----------
export default function SocialPosts() {
  useSetBreadcrumbs([{ label: 'Home', to: '/' }, { label: 'Venue Manager Portal', to: '/venue-manager' }, { label: 'Social posts' }]);
  const [view, setView] = useState({ status: 'loading', data: null, error: '' });
  const [tab, setTab] = useState('pending');
  const [dialog, setDialog] = useState(null); // { kind, post?, posts? }
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [notice, setNotice] = useState(null); // { kind: 'ok' | 'error', text }
  const [refreshing, setRefreshing] = useState(false);
  const firstLoad = useRef(true);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const data = await api.getSocialPosts();
      if (!alive.current) return;
      setView({ status: 'ready', data, error: '' });
      if (firstLoad.current) {
        firstLoad.current = false;
        if (!data.counts.pending && data.counts.upcoming) setTab('upcoming');
      }
    } catch (e) {
      if (!alive.current) return;
      setView((v) => (v.data ? { ...v, error: friendly(e) } : { status: 'error', data: null, error: friendly(e) }));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const data = view.data;
  const writes = !!(data && data.writes);
  const limits = (data && data.limits) || {};
  const items = useMemo(() => (data ? data.items : []), [data]);
  const shown = useMemo(() => {
    const list = items.filter((p) => p.tab === tab);
    return tab === 'posted' || tab === 'closed' ? [...list].reverse() : list;
  }, [items, tab]);
  const readyPosts = useMemo(() => items.filter(canDecide), [items]);

  const closeDialog = () => { if (!busy) { setDialog(null); setDialogError(''); } };
  const askFor = (next) => { setDialogError(''); setDialog(next); };

  // Runs one change, then refreshes the list. Buttons stay disabled the whole time.
  const perform = async (run, doneText) => {
    setBusy(true);
    setDialogError('');
    try {
      await run();
    } catch (e) {
      setDialogError(friendly(e));
      setBusy(false);
      return;
    }
    setDialog(null);
    setNotice({ kind: 'ok', text: doneText });
    await load();
    setBusy(false);
  };

  const onAction = (kind, post) => {
    if (kind === 'approve') askFor({ kind: 'approve', post });
    else if (kind === 'now') askFor({ kind: 'now', post });
    else if (kind === 'edit') askFor({ kind: 'edit', post });
    else if (kind === 'regenerate') askFor({ kind: 'regenerate', post });
    else if (kind === 'reject') askFor({ kind: 'reject', post });
    else if (kind === 'cancel') askFor({ kind: 'cancel', post });
    else if (kind === 'delete') askFor({ kind: 'delete', post });
    else if (kind === 'keep') {
      setNotice(null);
      perform(() => api.changeSocialPost(post.id, { action: 'cancel-delete' }), 'Done. The post will stay.');
    }
  };

  // "Save and approve" = an edit, then an approval, and only if the edit worked.
  const saveAndApprove = async (editBody, post) => {
    setBusy(true);
    setDialogError('');
    try {
      await api.changeSocialPost(post.id, editBody);
    } catch (e) {
      setDialogError(`Your changes were not saved, so the post has not been approved. ${friendly(e)}`);
      setBusy(false);
      return;
    }
    let approveError = '';
    try {
      await api.changeSocialPost(post.id, { action: 'confirm' });
    } catch (e) {
      approveError = friendly(e);
    }
    setDialog(null);
    setNotice(approveError
      ? { kind: 'error', text: `Your changes were saved, but the post has not been approved. ${approveError}` }
      : { kind: 'ok', text: 'Saved and approved.' });
    await load();
    setBusy(false);
  };

  const renderDialog = () => {
    if (!dialog) return null;
    const { kind, post } = dialog;
    const common = { busy, error: dialogError, onClose: closeDialog };
    if (kind === 'approve') {
      return (
        <ConfirmDialog {...common} title="Approve this post?" confirmLabel="Approve" onConfirm={() => perform(() => api.changeSocialPost(post.id, { action: 'confirm' }), 'Approved.')}>
          <p>{goesOut(post)}</p>
        </ConfirmDialog>
      );
    }
    if (kind === 'now') {
      return (
        <ConfirmDialog {...common} title="Post now?" confirmLabel="Post now" onConfirm={() => perform(() => api.changeSocialPost(post.id, { action: 'confirm', now: true }), 'Approved. It will be posted as soon as possible.')}>
          <p>This will post to {channelText(post)} as soon as possible, instead of at its planned time{post.date ? ` (${whenText(post)})` : ''}.</p>
        </ConfirmDialog>
      );
    }
    if (kind === 'all') {
      const list = dialog.posts;
      return (
        <ConfirmDialog {...common} title={`Approve all ${list.length}?`} confirmLabel={`Approve all ${list.length}`} onConfirm={() => perform(async () => {
          const r = await api.approveAllSocialPosts(list.map((p) => p.id));
          if (r.skipped && r.skipped.length) setNotice({ kind: 'error', text: `${r.updated} approved. ${r.skipped.length} could not be approved and are still waiting.` });
        }, `${list.length} ${list.length === 1 ? 'post' : 'posts'} approved.`)}>
          <p>This will approve {list.length === 1 ? 'this post' : `all ${list.length} posts`}. Each one goes out on its own date and time:</p>
          <ul className="sp-confirm-list">
            {list.slice(0, 12).map((p) => <li key={p.id}>{whenText(p)} on {channelText(p)}</li>)}
            {list.length > 12 && <li>…and {list.length - 12} more</li>}
          </ul>
        </ConfirmDialog>
      );
    }
    if (kind === 'cancel') {
      return (
        <ConfirmDialog {...common} danger title="Cancel this post?" confirmLabel="Cancel post" onConfirm={() => perform(() => api.changeSocialPost(post.id, { action: 'delete' }), 'Cancel request sent.')}>
          <p>This sends a request to cancel the post, so it doesn't go out on {channelText(post)} on {whenText(post)}. Until it's done it shows as "Being cancelled", and you can change your mind with Keep post.</p>
        </ConfirmDialog>
      );
    }
    if (kind === 'delete') {
      return (
        <ConfirmDialog {...common} danger title="Delete this post?" confirmLabel="Delete post" onConfirm={() => perform(() => api.changeSocialPost(post.id, { action: 'delete' }), 'Delete request sent.')}>
          <p>This sends a request to delete the post from {channelText(post)}. Until it's done it shows as "Being deleted", and you can change your mind with Keep post. Once it has been removed it can't be put back.</p>
        </ConfirmDialog>
      );
    }
    if (kind === 'reject') {
      return (
        <ReasonDialog {...common} danger title="Don't post this?" intro={`This post won't go out on ${channelText(post)}. It will move to Not posting.`} label="Reason" confirmLabel="Don't post"
          onConfirm={(reason) => perform(() => api.changeSocialPost(post.id, { action: 'reject', ...(reason ? { reason } : {}) }), "Done. This post won't be posted.")} />
      );
    }
    if (kind === 'regenerate') {
      return (
        <ReasonDialog {...common} title="Ask for a new version" intro="We'll write a new version of this post for you to check." label="What should change?" confirmLabel="Ask for a new version"
          onConfirm={(instruction) => perform(() => api.changeSocialPost(post.id, { action: 'regenerate', ...(instruction ? { instruction } : {}) }), 'Asked for a new version.')} />
      );
    }
    if (kind === 'edit') {
      return (
        <EditDialog {...common} post={post} limits={limits}
          onSave={(body) => perform(() => api.changeSocialPost(post.id, body), 'Saved. The post still needs approving.')}
          onSaveApprove={(body, after) => askFor({ kind: 'saveApprove', post, body, after })} />
      );
    }
    if (kind === 'saveApprove') {
      return (
        <ConfirmDialog {...common} title="Save and approve?" confirmLabel="Save and approve" onConfirm={() => saveAndApprove(dialog.body, post)}>
          <p>Your changes will be saved and the post approved. {goesOut(dialog.after)}</p>
        </ConfirmDialog>
      );
    }
    return null;
  };

  const counts = (data && data.counts) || {};
  const total = (key) => (typeof counts[key] === 'number' ? counts[key] : items.filter((p) => p.tab === key).length);
  const hiddenOlder = data && (tab === 'posted' || tab === 'closed') && total(tab) > shown.length;

  return (
    <div className="sx-page portal-theme sp-page">
      <div className="au-head">
        <Link to="/venue-manager" className="msg-icon-btn" aria-label="Back to Venue Manager Portal">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
        </Link>
        <span className="vm-title">
          <h1>Social posts</h1>
          {data && data.site && data.site.name && <span className="muted">{data.site.name}</span>}
        </span>
      </div>

      {view.status === 'loading' && <p aria-busy="true">Loading your posts…</p>}

      {view.status === 'error' && (
        <section className="card sp-state" role="alert">
          <p><strong>{view.error}</strong></p>
          <button type="button" className="btn btn-brand-green" onClick={load} disabled={refreshing}>{refreshing ? 'Trying…' : 'Try again'}</button>
        </section>
      )}

      {data && (
        <>
          {!writes && (
            <section className="card sp-viewonly" role="status">
              <p><strong>View only.</strong> Approving, editing and the other buttons are switched off on this version of Cue Sense, so you can look at the posts but not change them.</p>
            </section>
          )}
          {notice && (
            <div className={`sp-notice sp-notice-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
              <span>{notice.text}</span>
              <button type="button" className="sp-notice-x" aria-label="Dismiss this message" onClick={() => setNotice(null)}>×</button>
            </div>
          )}
          {view.error && <p className="error" role="alert">{view.error}</p>}

          <div className="sp-toolbar">
            <div className="sp-tabs" role="tablist" aria-label="Post groups">
              {TABS.map((t) => (
                <button key={t.key} type="button" role="tab" id={`sp-tab-${t.key}`} aria-selected={tab === t.key} aria-controls="sp-panel" className={`sp-tab${tab === t.key ? ' is-on' : ''}`} onClick={() => setTab(t.key)}>
                  {t.label} <span className="sp-tab-count">{total(t.key)}</span>
                </button>
              ))}
            </div>
            <button type="button" className="btn cs-btn-outline sp-refresh" onClick={() => { setNotice(null); load(); }} disabled={refreshing || busy}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>
          </div>

          <div id="sp-panel" role="tabpanel" aria-labelledby={`sp-tab-${tab}`}>
            {tab === 'pending' && readyPosts.length > 0 && (
              <div className="card sp-all">
                <span>{readyPosts.length === 1 ? '1 post is waiting for you.' : `${readyPosts.length} posts are waiting for you.`}</span>
                <button type="button" className="btn btn-brand-green" disabled={!writes || busy} onClick={() => askFor({ kind: 'all', posts: readyPosts })}>
                  {readyPosts.length === 1 ? 'It looks good' : `All ${readyPosts.length} look good`}
                </button>
              </div>
            )}
            {shown.length === 0 && <p className="muted sp-empty">{EMPTY[tab]}</p>}
            <div className="sp-grid">
              {shown.map((p) => <PostCard key={p.id} post={p} locked={!writes || busy} onAction={onAction} />)}
            </div>
            {hiddenOlder && <p className="muted vm-small">Showing the latest {shown.length} of {total(tab)}.</p>}
          </div>
        </>
      )}
      {renderDialog()}
    </div>
  );
}
