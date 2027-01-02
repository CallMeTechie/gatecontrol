'use strict';

// Einstellungen › Integrationen › MCP-Zugang (settings.njk section "mcp", docs/feature-mcp.md „Oberfläche“): the Linux
// computers on which an AI tool may get into GateControl, each with the way to its page, requests that wait, and whether
// everything is stopped. What an access may do is decided on the page of the computer (claude-code.js), nothing here.
// Everything comes from /api/v1/mcp and stands here as text only.
(function () {
  const list = document.getElementById('st-mcp-list');
  const D = window.GCDialog;
  if (!list || !D) return;
  const el = D.el;
  const $ = (id) => document.getElementById(id);
  const t = (key, p) => { const s = window.GC && window.GC.t && window.GC.t[key] != null ? window.GC.t[key] : key; return window.GCSettingsUI ? window.GCSettingsUI.fmt(s, p) : s; };
  const lang = (window.GC && window.GC.language) || undefined;
  const get = async (path) => { const r = await window.api.get(`/api/v1/mcp${path}`); if (!r || r.ok === false) throw new Error('failed'); return r; };
  const button = (key, href, primary, name) => el('a', { class: `pgx-btn pgx-btn-sm${primary ? ' pgx-btn-pri' : ''}`, href, text: t(key), 'aria-label': name ? `${t(key)}: ${name}` : null });
  const row = (title, sub, pill, tone, link) => el('li', { class: 'stx-row' }, [el('span', { class: 'stx-nm' }, [el('b', { text: title }), sub ? el('small', { text: sub }) : null]), pill ? el('span', { class: 'pgx-pill', 'data-tone': tone, text: pill }) : null, link]);

  /** What an access of this computer is like right now: the best of its accounts. */
  function stateOf(accesses, stopped) {
    if (!accesses.length) return ['none', null];
    if (stopped) return ['stopped', 'crit'];
    if (!accesses.some((a) => a.enabled)) return ['off', null];
    const works = accesses.filter((a) => a.enabled && !a.problem);
    if (!works.length) return ['blocked', 'warn'];
    return works.some((a) => a.lastUsedAt) ? ['on', 'good'] : ['waiting', 'warn'];
  }

  async function load() {
    try {
      const [mcp, c, q, cloud] = await Promise.all([get(''), get('/computers'), get('/requests?state=open&limit=50'), get('/cloud')]);
      const open = q.requests.filter((r) => r.state === 'open' && !r.byPerson);
      $('st-mcp-open').hidden = !open.length;
      $('st-mcp-requests').replaceChildren(...open.map((r) => row(t('st.mcp.asks'), [r.access && r.access.computer, new Date(r.createdAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · '), null, null, button('st.mcp.look', `/settings/mcp/requests/${r.id}`, true))));
      $('st-mcp-stopped').hidden = !mcp.stopped;
      list.replaceChildren(...c.computers.map((p) => {
        const mine = mcp.accesses.filter((a) => a.peerId === p.id);
        const [key, tone] = stateOf(mine, mcp.stopped);
        return row(p.name, mine.map((a) => t('st.mcp.account', { account: a.account })).join(', '), t(`st.mcp.is.${key}`), tone, button('st.mcp.open', `/settings/mcp/computers/${p.id}`, false, p.name));
      }));
      const joined = cloud.accesses.filter((a) => a.enabled && !a.problem).length;
      const [is, tone] = cloud.on && mcp.stopped ? ['stopped', 'crit'] : !cloud.on ? ['off', null] : joined ? ['on', 'good'] : ['waiting', 'warn'];
      $('st-mcp-cloud').replaceChildren(row(t('st.mcp.cloud_row'), joined ? t(joined === 1 ? 'st.mcp.cloud_one' : 'st.mcp.cloud_many', { n: joined }) : null, t(`st.mcp.is.${is}`), tone, button(cloud.on || cloud.accesses.length ? 'st.mcp.open' : 'st.mcp.setup', '/settings/mcp/cloud', false, t('st.mcp.cloud'))));
      if (!c.computers.length) list.append(row(t('st.mcp.none'), t('st.mcp.none_sub'), null, null, button('st.mcp.to_peers', '/peers')));
    } catch (_) {
      $('st-mcp-cloud').replaceChildren();
      list.replaceChildren(el('li', { class: 'st-empty', role: 'alert', text: t('st.mcp.err') }));
    }
  }
  (window.GCSettingsExt = window.GCSettingsExt || {}).mcp = { load };
}());
