// Little illustrated tiles for the daily-jobs pop-up (Matt, 2026-12-09). Original artwork in the app's
// green and gold - no photos or outside images, so the pop-up loads instantly.
const TILES = {
  social: ['#3c9c48', '#123d24'],
  megaphone: ['#d9a62a', '#a67d1f'],
  clipboard: ['#2f7d39', '#0a2617'],
  glass: ['#d9a62a', '#8a5a12'],
  broom: ['#3c9c48', '#2f7d39'],
  table: ['#2f7d39', '#123d24'],
  cash: ['#d9a62a', '#a67d1f'],
  stock: ['#3c9c48', '#123d24'],
  calendar: ['#2f7d39', '#123d24'],
  star: ['#d9a62a', '#a67d1f'],
  phone: ['#3c9c48', '#2f7d39'],
  shield: ['#2f7d39', '#0a2617'],
};

export const ICON_LABELS = {
  social: 'Social media', megaphone: 'Announce', clipboard: 'Checklist', glass: 'Bar', broom: 'Cleaning', table: 'Pool table',
  cash: 'Takings', stock: 'Stock', calendar: 'Calendar', star: 'Special', phone: 'Phone', shield: 'Safety',
};

const ART = {
  social: (<><rect x="14" y="8" width="20" height="32" rx="4" fill="#fff" /><rect x="17" y="13" width="14" height="14" rx="2" fill="#d9a62a" opacity="0.35" /><path d="M24 25.5l-4.2-4.1a2.6 2.6 0 013.7-3.6l.5.5.5-.5a2.6 2.6 0 013.7 3.6z" fill="#e0453a" /><circle cx="24" cy="34" r="1.6" fill="#123d24" /></>),
  megaphone: (<><path d="M12 20h8l14-8v24l-14-8h-8z" fill="#fff" /><rect x="14" y="30" width="6" height="8" rx="2" fill="#fff" opacity="0.8" /><path d="M38 19c2 3 2 7 0 10" stroke="#fff" strokeWidth="2.5" fill="none" strokeLinecap="round" /></>),
  clipboard: (<><rect x="12" y="10" width="24" height="30" rx="4" fill="#fff" /><rect x="18" y="7" width="12" height="7" rx="2" fill="#d9a62a" /><path d="M17 22l3 3 5-6M17 31l3 3 5-6" stroke="#2f7d39" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /><path d="M28 22h5M28 31h5" stroke="#9aa39d" strokeWidth="2.4" strokeLinecap="round" /></>),
  glass: (<><path d="M14 10h20l-3 28a3 3 0 01-3 3H20a3 3 0 01-3-3z" fill="#fff" opacity="0.9" /><path d="M15.2 20h17.6l-1.6 18a3 3 0 01-3 3h-8.4a3 3 0 01-3-3z" fill="#f0b83a" /><path d="M15 14h18" stroke="#fff" strokeWidth="4" strokeLinecap="round" /></>),
  broom: (<><path d="M32 8L21 26" stroke="#fff" strokeWidth="3.4" strokeLinecap="round" /><path d="M14 28l9-4 7 6-4 11c-5 1-11-2-14-7z" fill="#fff" /><path d="M18 31l-1 6M23 33l-1 6M28 35l-1 4" stroke="#d9a62a" strokeWidth="2" strokeLinecap="round" /></>),
  table: (<><rect x="7" y="13" width="34" height="22" rx="5" fill="#fff" /><rect x="10.5" y="16.5" width="27" height="15" rx="2.5" fill="#3c9c48" /><circle cx="19" cy="24" r="3" fill="#fff" /><circle cx="28" cy="22" r="3" fill="#d9a62a" /><circle cx="30" cy="27.5" r="3" fill="#e0453a" /></>),
  cash: (<><rect x="8" y="14" width="32" height="20" rx="4" fill="#fff" /><circle cx="24" cy="24" r="5.5" fill="#d9a62a" /><path d="M24 21v6M22 22.5h3a1.2 1.2 0 010 2.4h-2a1.2 1.2 0 000 2.4h3" stroke="#fff" strokeWidth="1.4" fill="none" strokeLinecap="round" /><circle cx="14" cy="24" r="1.7" fill="#3c9c48" /><circle cx="34" cy="24" r="1.7" fill="#3c9c48" /></>),
  stock: (<><path d="M24 9l14 6v17l-14 7-14-7V15z" fill="#fff" /><path d="M10 15l14 6 14-6M24 21v18" stroke="#d9a62a" strokeWidth="2.4" fill="none" strokeLinejoin="round" /></>),
  calendar: (<><rect x="9" y="12" width="30" height="27" rx="4" fill="#fff" /><rect x="9" y="12" width="30" height="8" rx="4" fill="#d9a62a" /><path d="M16 9v6M32 9v6" stroke="#fff" strokeWidth="3" strokeLinecap="round" /><circle cx="17" cy="27" r="2" fill="#2f7d39" /><circle cx="24" cy="27" r="2" fill="#2f7d39" /><circle cx="31" cy="27" r="2" fill="#2f7d39" /><circle cx="17" cy="33" r="2" fill="#9aa39d" /><circle cx="24" cy="33" r="2" fill="#9aa39d" /></>),
  star: (<path d="M24 8l4.9 10 11 1.6-8 7.7 1.9 10.9L24 32.9l-9.8 5.3 1.9-10.9-8-7.7 11-1.6z" fill="#fff" strokeLinejoin="round" />),
  phone: (<><rect x="15" y="8" width="18" height="32" rx="4" fill="#fff" /><rect x="18" y="13" width="12" height="17" rx="1.5" fill="#3c9c48" opacity="0.5" /><circle cx="24" cy="35" r="1.8" fill="#123d24" /></>),
  shield: (<><path d="M24 8l14 5v11c0 8-6 13-14 16-8-3-14-8-14-16V13z" fill="#fff" /><path d="M17.5 24l4.5 4.5 8.5-9" stroke="#2f7d39" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" /></>),
};

export default function DailyJobIcon({ name, size = 48 }) {
  const key = ART[name] ? name : 'clipboard';
  const [a, b] = TILES[key];
  const id = `dj-g-${key}`;
  return (
    <svg className="dj-icon" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={a} />
          <stop offset="1" stopColor={b} />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="12" fill={`url(#${id})`} />
      {ART[key]}
    </svg>
  );
}
