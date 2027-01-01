'use strict';

// The red band on every page of the administration while Claude Code works without asking (templates/aurora/layout.njk,
// docs/feature-mcp.md „Zugriff auf Zeit“): on which computer, how long still, and „Sofort beenden“ without a question.
(function () {
  const band = document.getElementById('claude-band');
  if (!band) return;
  const text = band.dataset;
  let running = [];
  let at = 0;
  let timer = null;

  const ns = 'http://www.w3.org/2000/svg';
  function sign() {
    const s = document.createElementNS(ns, 'svg');
    [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']].forEach((a) => s.setAttribute(a[0], a[1]));
    ['M12 4 2.5 20h19L12 4z', 'M12 10v4M12 17h.01'].forEach((d) => { const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d); s.append(p); });
    return s;
  }
  const rest = (g) => g.secondsLeft - (performance.now() - at) / 1000;
  function left(s) {
    if (s >= 7200) return text.hours.replace('{{n}}', String(Math.round(s / 3600)));
    const n = Math.max(1, Math.ceil(s / 60));
    return n === 1 ? text.minute : text.minutes.replace('{{n}}', String(n));
  }
  function draw() {
    clearTimeout(timer);
    const on = running.filter((g) => rest(g) > 0);
    band.hidden = !on.length;
    const focus = band.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    band.replaceChildren(...on.map((g) => {
      const row = document.createElement('div');
      row.className = 'clb-row';
      const words = document.createElement('span');
      const title = document.createElement('b');
      title.textContent = text.title;
      words.append(title, ` ${text.on.split('{{computer}}').join(g.computer).split('{{left}}').join(left(rest(g)))}`);
      const end = document.createElement('button');
      end.type = 'button';
      end.className = 'btn';
      end.dataset.id = String(g.accessId);
      end.textContent = text.end;
      end.addEventListener('click', () => stop(g, end));
      row.append(sign(), words, end);
      return row;
    }));
    if (focus) { const b = band.querySelector(`[data-id="${focus}"]`); if (b) b.focus(); }
    if (on.length) timer = setTimeout(() => { if (on.some((g) => rest(g) <= 0)) look(); else draw(); }, Math.max(500, Math.min(20000, Math.min(...on.map(rest)) * 1000 + 300)));
  }
  function take(list) { running = Array.isArray(list) ? list : []; at = performance.now(); draw(); }
  async function look() {
    try {
      const r = await (await fetch('/api/v1/mcp/full', { headers: { Accept: 'application/json' } })).json();
      if (!r || !r.ok) return;
      const was = running.map((g) => g.accessId).join();
      take(r.running);
      if (was !== running.map((g) => g.accessId).join()) document.dispatchEvent(new CustomEvent('gc:claude-time'));
    } catch { timer = setTimeout(look, 10000); }
  }
  async function stop(g, button) {
    button.disabled = true;
    try {
      const r = await (await fetch(`/api/v1/mcp/accesses/${g.accessId}/full`, { method: 'DELETE', headers: { Accept: 'application/json', 'X-CSRF-Token': window.GC.csrfToken } })).json();
      if (!r.ok) throw new Error(r.error);
      running = running.filter((x) => x.accessId !== g.accessId);
      draw();
      document.dispatchEvent(new CustomEvent('gc:claude-time'));
    } catch (e) { button.disabled = false; if (window.GCDialog) window.GCDialog.alert({ danger: true, message: (e && e.message) || text.end }); look(); }
  }

  try { take(JSON.parse(text.running)); } catch { take([]); }
  // somebody switched it on or off: at once on every page that is open
  document.addEventListener('gc:activity', (e) => { const t = e.detail && e.detail.eventType; if (/^mcp_(?:grant|stopped|access)/.test(t || '')) { look(); document.dispatchEvent(new CustomEvent('gc:claude-time')); } });
  document.addEventListener('gc:reconnected', look);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) look(); });
}());
