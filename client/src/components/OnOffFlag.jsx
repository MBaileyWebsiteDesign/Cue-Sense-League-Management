import './onOffFlag.css';

// A tick box shown as a pill: light green with "On", light red with "Off" (Matt, 2026-12-09).
// Several sit side by side and wrap on a narrow screen. Put them inside <div className="oo-flags">.
export default function OnOffFlag({ label, checked, disabled, onChange }) {
  return (
    <label className={`oo-flag ${checked ? 'is-on' : 'is-off'}`}>
      <input type="checkbox" checked={!!checked} disabled={disabled} onChange={onChange} />
      <span>{label}: <strong>{checked ? 'On' : 'Off'}</strong></span>
    </label>
  );
}
