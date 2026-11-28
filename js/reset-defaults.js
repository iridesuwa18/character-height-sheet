// ── reset-defaults.js ────────────────────────────────────────────────
// Right-click (desktop) or press-and-hold (touch / mouse) on a field to put it
// back to its default value. One delegated listener, so fields the app creates
// later (iris layers, chin point boxes) work too.
//
// What counts as the default:
//   • the value written in the HTML (value="…", checked, <option selected>)
//   • shape pickers: the value of their hidden input (iris layers: "circle")
//   • iris layer fields: Width/Height 100, H-/V-Pos 50, both checkboxes off
//   • chin point X/Y boxes: where that point sits on a fresh chin
//   • anything can override this with data-default="…" on the element
//
// Scope: only the Face tab for now. To cover another tab, add its selector to SCOPES.
// Text / password / file inputs (filename, preset name, GitHub token) are never touched.
(function () {
  const SCOPES = ['#tab-face'];
  const HOLD_MS = 600;      // how long a press has to last to count as "hold"
  const MOVE_TOL = 10;      // px of finger/mouse travel that cancels the hold
  const DEDUPE_MS = 500;    // long-press can fire both the hold timer and a contextmenu on the same field; reset once
  const SKIP_ID = /^(gh|facePreset)/;
  const PICKER_HIDDEN = {   // picker container id -> hidden input holding its value
    eyeShapePicker: 'eyeShape', noseShapePicker: 'noseShape', noseSideShapePicker: 'noseSideShape',
    mouthShapePicker: 'mouthShape', browShapePickerNew: 'browShapeHidden', earShapePickerNew: 'earShape',
  };
  // A hidden input's .defaultValue follows .value (browsers quirk), so it can't be trusted later:
  // snapshot the picker defaults now, while they still hold what the HTML says.
  const PICKER_DEFAULT = {};
  Object.entries(PICKER_HIDDEN).forEach(([pickerId, hiddenId]) => {
    const h = document.getElementById(hiddenId);
    if (h) PICKER_DEFAULT[pickerId] = h.getAttribute('value');
  });
  const IRIS_DEFAULTS = [[/^width/i, '100'], [/^height/i, '100'], [/^h-?pos/i, '50'], [/^v-?pos/i, '50']];

  const css = `
    @keyframes rdFlash {
      0%   { box-shadow: 0 0 0 0 rgba(240,192,64,0.9), 0 0 14px 3px rgba(240,192,64,0.7); }
      100% { box-shadow: 0 0 0 8px rgba(240,192,64,0), 0 0 0 0 rgba(240,192,64,0); }
    }
    .rd-flash { animation: rdFlash 0.6s ease-out; border-radius: 8px; }
  `;
  const styleEl = document.createElement('style');
  styleEl.textContent = css;
  document.head.appendChild(styleEl);

  const inScope = el => SCOPES.some(sel => el.closest(sel));

  function isField(el) {
    if (!el || !el.matches || !el.matches('input,select')) return false;
    if (el.disabled || !inScope(el) || SKIP_ID.test(el.id || '')) return false;
    if (el.tagName === 'INPUT' && !['range', 'number', 'checkbox'].includes((el.type || '').toLowerCase())) return false;
    return true;
  }

  // → {checked} for checkboxes, {value} for everything else, or null if unknown
  function getDefault(el) {
    const isCb = el.type === 'checkbox';
    if (el.dataset.default !== undefined) {
      return isCb ? { checked: el.dataset.default === 'true' || el.dataset.default === '1' } : { value: el.dataset.default };
    }
    if (el.classList.contains('chin-pt-input') && typeof faceChinPointDefault === 'function') {
      const v = faceChinPointDefault(el.dataset.chinId, el.dataset.axis);
      return v == null ? null : { value: String(v) };
    }
    if (el.closest('.iris-card')) {
      if (isCb) return { checked: false };
      const label = (el.closest('.ctrl-group')?.querySelector('.ctrl-label')?.textContent || '').trim();
      const hit = IRIS_DEFAULTS.find(([re]) => re.test(label));
      return hit ? { value: hit[1] } : null;
    }
    if (isCb) return { checked: el.defaultChecked };
    if (el.tagName === 'SELECT') {
      const opt = [...el.options].find(o => o.defaultSelected) || el.options[0];
      return opt ? { value: opt.value } : null;
    }
    return el.defaultValue === '' ? null : { value: el.defaultValue };
  }

  function resetField(el) {
    const d = getDefault(el);
    if (!d) return null;
    let changed;
    if ('checked' in d) { changed = el.checked !== d.checked; el.checked = d.checked; }
    else { changed = String(el.value) !== String(d.value); el.value = d.value; }
    if (changed) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      // These two only take effect on Generate; do it for the person so the reset is visible.
      if ((el.id === 'chinPoints' || el.id === 'prominentFace') && typeof generateFace === 'function') generateFace();
    }
    return { el, d, changed };
  }

  function resetPicker(picker) {
    let def = null;
    if (picker.closest('.iris-card')) def = 'circle';
    else def = PICKER_DEFAULT[picker.id] || null;
    if (!def) return null;
    const tile = [...picker.querySelectorAll('[data-value]')].find(t => t.dataset.value === def);
    if (!tile) return null;
    const already = tile.classList.contains('selected');
    if (!already) { resetting = true; tile.click(); resetting = false; }
    return { picker, changed: !already, label: def };
  }

  // What was pressed? → {fields:[…]} | {picker} | null
  function targetsFor(t) {
    if (!(t instanceof Element)) return null;
    const picker = t.closest('.shape-grid,.shape-picker');
    if (picker && inScope(picker)) return { picker };
    const f = t.closest('input,select');
    if (f) return isField(f) ? { fields: [f] } : null;
    const lab = t.closest('label');
    if (lab) { const i = lab.querySelector('input'); if (isField(i)) return { fields: [i] }; }
    const grp = t.closest('.ctrl-group');          // pressing a field's label resets that field
    if (grp) {
      const fs = [...grp.querySelectorAll('input,select')].filter(isField);
      if (fs.length && fs.length <= 2) return { fields: fs };   // a slider + its number box
    }
    return null;
  }

  let resetting = false, lastReset = 0, lastKey = null, suppressUntil = 0;

  function flash(el) {
    const host = el.closest('.flag-pill') || el.closest('.ctrl-group') || el;
    host.classList.remove('rd-flash'); void host.offsetWidth; host.classList.add('rd-flash');
    host.addEventListener('animationend', () => host.classList.remove('rd-flash'), { once: true });
  }
  function toast(msg) { if (typeof window.showToast3D === 'function') window.showToast3D(msg, 1400); }

  function doReset(tg, fromHold) {
    const now = Date.now();
    const key = tg.picker || tg.fields[0];
    if (key === lastKey && now - lastReset < DEDUPE_MS) return;   // same press reported twice (timer + contextmenu)
    lastKey = key; lastReset = now;
    if (fromHold) suppressUntil = now + 800;       // swallow the click that follows the hold's release
    if (tg.picker) {
      const r = resetPicker(tg.picker);
      if (!r) return;
      flash(tg.picker);
      toast(r.changed ? `↺ Reset to default (${r.label})` : 'Already at default');
      return;
    }
    const results = tg.fields.map(resetField).filter(Boolean);
    if (!results.length) return;
    results.forEach(r => flash(r.el));
    if (!results.some(r => r.changed)) { toast('Already at default'); return; }
    const first = results[0];
    const shown = 'checked' in first.d ? (first.d.checked ? 'on' : 'off') : first.d.value;
    toast(`↺ Reset to default (${shown})`);
  }

  // ── right-click ──
  document.addEventListener('contextmenu', e => {
    const tg = targetsFor(e.target);
    if (!tg) return;
    e.preventDefault();
    cancelHold();
    doReset(tg, false);
  }, true);

  // ── press and hold ──
  let timer = null, sx = 0, sy = 0;
  function cancelHold() { if (timer) { clearTimeout(timer); timer = null; } }

  document.addEventListener('pointerdown', e => {
    suppressUntil = 0;
    cancelHold();
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const tg = targetsFor(e.target);
    if (!tg) return;
    // A mouse press on a dropdown opens its list straight away; right-click is the way there.
    if (e.pointerType === 'mouse' && tg.fields && e.target.closest('select')) return;
    sx = e.clientX; sy = e.clientY;
    timer = setTimeout(() => { timer = null; doReset(tg, true); }, HOLD_MS);
  }, true);
  document.addEventListener('pointermove', e => {
    if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > MOVE_TOL) cancelHold();
  }, true);
  ['pointerup', 'pointercancel', 'dragstart', 'wheel', 'scroll'].forEach(ev =>
    document.addEventListener(ev, cancelHold, true));
  // Someone dragging a slider or typing is editing, not holding.
  document.addEventListener('input', e => { if (!resetting) cancelHold(); }, true);

  document.addEventListener('click', e => {
    if (resetting || Date.now() > suppressUntil) return;
    if (!targetsFor(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
})();
