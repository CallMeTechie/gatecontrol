'use strict';

// ─── Toggle switches ────────────────────────────────────
document.querySelectorAll('.toggle').forEach(t => {
  if (t.dataset.managed) return; // Skip toggles managed by specific JS (e.g. route auth)
  // Accessibility: add ARIA attributes and keyboard support
  if (!t.getAttribute('role')) t.setAttribute('role', 'switch');
  if (!t.getAttribute('tabindex')) t.setAttribute('tabindex', '0');
  t.setAttribute('aria-checked', t.classList.contains('on') ? 'true' : 'false');
  t.addEventListener('click', () => {
    t.classList.toggle('on');
    t.setAttribute('aria-checked', t.classList.contains('on') ? 'true' : 'false');
  });
  t.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      t.click();
    }
  });
});

// ─── Tab switching ──────────────────────────────────────
document.querySelectorAll('.tabs').forEach(tabs => {
  tabs.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
    });
  });
});

// ─── API helper ─────────────────────────────────────────
function handleCsrfRotation(data) {
  if (data && data.csrfToken) {
    window.GC.csrfToken = data.csrfToken;
  }
  if (data && data.web_server && !data.warning) webServerNotice(data.web_server);
  return data;
}

// Stored, but the web server does not have it yet (services/caddySync.js). Shown above what the page itself says, and
// once more when the page loads anew in the meantime. A web server of another instance is said once per tab: it stays so.
const WEB_SERVER_KEY = 'gc-web-server';
function webServerNotice(state) {
  try {
    if (state === 'other_instance' && sessionStorage.getItem(`${WEB_SERVER_KEY}-other`)) return;
    if (state === 'other_instance') sessionStorage.setItem(`${WEB_SERVER_KEY}-other`, '1');
    sessionStorage.setItem(WEB_SERVER_KEY, state);
  } catch { /* without storage it is said now and that is all */ }
  setTimeout(() => {
    const text = window.GC.t && window.GC.t[`web_server.${state}`];
    if (!text) return;
    window.showToast(text, state === 'other_instance' ? 'info' : 'warning');
    // above the place of the others: „Saved“ of the page may come before or after it
    document.body.lastElementChild.classList.add('toast-web-server');
    setTimeout(() => { try { sessionStorage.removeItem(WEB_SERVER_KEY); } catch { /* nothing was kept */ } }, 2500);
  }, 80);
}
window.addEventListener('DOMContentLoaded', () => {
  let state = null;
  try { state = sessionStorage.getItem(WEB_SERVER_KEY); sessionStorage.removeItem(WEB_SERVER_KEY); } catch { state = null; }
  if (state) { try { sessionStorage.removeItem(`${WEB_SERVER_KEY}-other`); } catch { /* said again */ } webServerNotice(state); }
});

function apiUrl(url) {
  // Rewrite /api/ to /api/v1/ for all API calls
  if (url.startsWith('/api/') && !url.startsWith('/api/v1/')) {
    return '/api/v1/' + url.slice(5);
  }
  return url;
}

// Build an Error from a non-ok response, preferring the server's own
// `error` message (e.g. a 409 port-conflict explanation) over the opaque
// "API error: <status>" so the user sees what actually went wrong.
async function apiError(res) {
  try {
    const body = await res.json().then(handleCsrfRotation);
    if (body && body.error) {
      const err = new Error(body.error);
      // Machine-readable payload (e.g. 409 port conflicts carry
      // body.conflict.suggestedPort) for callers that can self-heal.
      err.data = body;
      return err;
    }
  } catch { /* non-JSON body — fall through */ }
  return new Error(`API error: ${res.status}`);
}

// A change of the sign-in (2FA, passkeys, passwords of others …) needs a fresh confirmation: the server says
// REAUTH_REQUIRED, account-confirm.js asks, the same request goes out once more with the token.
async function fetchConfirmed(url, init) {
  const res = await fetch(url, init);
  if (res.status !== 403 || !window.GCConfirm) return res;
  let body = null;
  try { body = await res.clone().json(); } catch { return res; }
  if (!body || body.code !== 'REAUTH_REQUIRED') return res;
  const token = await window.GCConfirm.ask({ method: init.method, path: url, level: body.level, text: body.text });
  if (!token) return res;
  return fetch(url, { ...init, headers: { ...init.headers, 'X-CSRF-Token': window.GC.csrfToken, 'X-GC-Confirm': token } });
}

window.api = {
  async get(url) {
    url = apiUrl(url);
    const res = await fetch(url, {
      headers: { 'Accept': 'application/json' },
    });
    if (!res.ok) throw await apiError(res);
    try { return await res.json(); } catch { throw new Error('Invalid response from server'); }
  },

  async post(url, data) {
    url = apiUrl(url);
    const res = await fetchConfirmed(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': window.GC.csrfToken,
      },
      body: JSON.stringify(data),
    });
    // Return 400 validation errors as data (with ok: false + fields) instead of throwing
    if (res.status === 400) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
    }
    if (res.status === 403) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Forbidden'); }
    }
    if (res.status === 429) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Too many requests'); }
    }
    if (!res.ok) throw await apiError(res);
    try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
  },

  async put(url, data) {
    url = apiUrl(url);
    const res = await fetchConfirmed(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': window.GC.csrfToken,
      },
      body: JSON.stringify(data),
    });
    if (res.status === 400) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
    }
    if (res.status === 403) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Forbidden'); }
    }
    if (res.status === 429) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Too many requests'); }
    }
    if (!res.ok) throw await apiError(res);
    try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
  },

  async patch(url, data) {
    url = apiUrl(url);
    const res = await fetchConfirmed(url, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': window.GC.csrfToken,
      },
      body: JSON.stringify(data),
    });
    if (res.status === 400) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
    }
    if (res.status === 403) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Forbidden'); }
    }
    if (res.status === 429) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Too many requests'); }
    }
    if (!res.ok) throw await apiError(res);
    try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
  },

  async del(url) {
    url = apiUrl(url);
    const res = await fetchConfirmed(url, {
      method: 'DELETE',
      headers: {
        'Accept': 'application/json',
        'X-CSRF-Token': window.GC.csrfToken,
      },
    });
    if (res.status === 403) {
      try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Forbidden'); }
    }
    if (!res.ok) throw await apiError(res);
    try { return await res.json().then(handleCsrfRotation); } catch { throw new Error('Invalid response from server'); }
  },
};

// ─── Bytes formatter ────────────────────────────────────
window.formatBytes = function(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(bytes);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
};

// ─── Flash auto-dismiss ─────────────────────────────────
document.querySelectorAll('.flash').forEach(el => {
  setTimeout(() => {
    el.style.transition = 'opacity 0.3s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, 5000);
});

// ─── Language switcher (topbar) ─────────────────────────
(function() {
  var langSwitcher = document.getElementById('lang-switcher');
  if (langSwitcher) {
    langSwitcher.addEventListener('click', async function(e) {
      var btn = e.target.closest('[data-lang]');
      if (!btn || btn.classList.contains('active')) return;
      try {
        await api.post('/api/settings/language', { language: btn.dataset.lang });
        window.location.reload();
      } catch(err) { console.error('Language switch failed:', err); }
    });
  }
})();

// ─── Profile dropdown ───────────────────────────────────
(function() {
  var profile = document.getElementById('topbar-profile');
  var dropdown = document.getElementById('topbar-dropdown');
  if (!profile || !dropdown) return;

  profile.querySelector('.topbar-avatar').addEventListener('click', function(e) {
    e.stopPropagation();
    dropdown.classList.toggle('open');
  });

  document.addEventListener('click', function(e) {
    if (!profile.contains(e.target)) dropdown.classList.remove('open');
  });

  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') dropdown.classList.remove('open');
  });
})();

// ─── Button loading states ──────────────────────────────
window.btnLoading = function(btn) {
  if (!btn) return;
  btn._origChildren = Array.from(btn.childNodes).map(n => n.cloneNode(true));
  btn.classList.add('is-loading');
  btn.disabled = true;
};
window.btnReset = function(btn) {
  if (!btn) return;
  btn.classList.remove('is-loading');
  btn.disabled = false;
  if (btn._origChildren) {
    while (btn.firstChild) btn.removeChild(btn.firstChild);
    btn._origChildren.forEach(n => btn.appendChild(n));
  }
};

// ─── Modal system (global) ──────────────────────────────
(function() {
  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  var previousFocus = null;

  window.openModal = function(id) {
    var overlay = document.getElementById(id);
    if (!overlay) return;
    previousFocus = document.activeElement;
    overlay.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    // Focus first focusable element inside modal
    var modal = overlay.querySelector('.modal');
    if (modal) {
      var first = modal.querySelector(FOCUSABLE);
      if (first) first.focus();
    }
  };

  window.closeModal = function(id) {
    var overlay = document.getElementById(id);
    if (!overlay) return;
    overlay.style.display = 'none';
    document.body.style.overflow = '';
    if (previousFocus) {
      previousFocus.focus();
      previousFocus = null;
    }
  };

  // Close on close button only (not overlay click)
  document.addEventListener('click', function(e) {
    if (e.target.closest('[data-close-modal]')) {
      var overlay = e.target.closest('.modal-overlay');
      if (overlay) {
        overlay.style.display = 'none';
        document.body.style.overflow = '';
        if (previousFocus) { previousFocus.focus(); previousFocus = null; }
      }
    }
  });

  // Escape key + focus trap (Tab/Shift+Tab)
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay').forEach(function(m) { m.style.display = 'none'; });
      document.body.style.overflow = '';
      if (previousFocus) { previousFocus.focus(); previousFocus = null; }
      return;
    }

    if (e.key !== 'Tab') return;

    // Find the currently visible modal
    var active = null;
    document.querySelectorAll('.modal-overlay').forEach(function(m) {
      if (m.style.display === 'flex') active = m;
    });
    if (!active) return;

    var modal = active.querySelector('.modal');
    if (!modal) return;

    var focusable = Array.from(modal.querySelectorAll(FOCUSABLE));
    if (focusable.length === 0) return;

    var first = focusable[0];
    var last = focusable[focusable.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
})();

// ─── Shared escapeHtml ──────────────────────────────────
window.escapeHtml = function(str) {
  if (!str) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g, '&#039;');
};

// ─── Shared error helpers ───────────────────────────────
window.showError = function(containerId, message) {
  const el = document.getElementById(containerId);
  if (el) { el.textContent = message; el.style.display = 'block'; }
};
window.hideError = function(containerId) {
  const el = document.getElementById(containerId);
  if (el) { el.textContent = ''; el.style.display = 'none'; }
};

/**
 * Show field-level validation errors under input fields.
 * @param {Object} fields - { fieldName: "error message" }
 * @param {Object} fieldMap - { fieldName: "input-element-id" }
 */
window.showFieldErrors = function(fields, fieldMap) {
  // Clear previous field errors
  document.querySelectorAll('.field-error').forEach(function(el) { el.remove(); });
  document.querySelectorAll('.field-invalid').forEach(function(el) { el.classList.remove('field-invalid'); });

  if (!fields || !fieldMap) return;
  var firstInput = null;
  for (var field in fields) {
    var inputId = fieldMap[field];
    if (!inputId) continue;
    var input = document.getElementById(inputId);
    if (!input) continue;
    input.classList.add('field-invalid');
    var errEl = document.createElement('div');
    errEl.className = 'field-error';
    errEl.textContent = fields[field];
    input.parentNode.insertBefore(errEl, input.nextSibling);
    if (!firstInput) firstInput = input;
  }
  if (firstInput) firstInput.focus();
};

window.clearFieldErrors = function() {
  document.querySelectorAll('.field-error').forEach(function(el) { el.remove(); });
  document.querySelectorAll('.field-invalid').forEach(function(el) { el.classList.remove('field-invalid'); });
};

// ─── Shared message helper ──────────────────────────────
window.showMessage = function(containerId, message, type) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.textContent = message;
  el.className = 'flash ' + (type === 'error' ? 'flash-error' : 'flash-success');
  el.style.display = 'block';
  if (type !== 'error') setTimeout(() => { el.style.display = 'none'; }, 5000);
};

// ─── Sidebar: fold the plugin groups "Zuhause" / "Apps" ──────
// (partials/sidebar.njk). The folded groups are remembered per browser; the
// page that is open stays visible inside a folded group.
(function() {
  var sidebar = document.getElementById('sidebar');
  if (!sidebar) return;
  var KEY = 'gc-nav-folded';
  var folded = [];
  try { folded = JSON.parse(localStorage.getItem(KEY) || '[]') || []; } catch (e) { folded = []; }
  if (!Array.isArray(folded)) folded = [];
  function apply() {
    sidebar.querySelectorAll('[data-nav-fold-btn]').forEach(function(btn) {
      var sec = btn.getAttribute('data-nav-fold-btn');
      var closed = folded.indexOf(sec) !== -1;
      btn.setAttribute('aria-expanded', closed ? 'false' : 'true');
      sidebar.querySelectorAll('a.nav-item[data-nav-sec="' + sec + '"]').forEach(function(a) {
        a.hidden = closed && !a.classList.contains('active');
      });
    });
  }
  sidebar.addEventListener('click', function(e) {
    var btn = e.target.closest('[data-nav-fold-btn]');
    if (!btn) return;
    var sec = btn.getAttribute('data-nav-fold-btn');
    var i = folded.indexOf(sec);
    if (i === -1) folded.push(sec); else folded.splice(i, 1);
    try { localStorage.setItem(KEY, JSON.stringify(folded)); } catch (err) { /* private mode: not remembered */ }
    apply();
  });
  apply();
})();

// ─── Mobile sidebar toggle ──────────────────────────────
(function() {
  var toggle = document.getElementById('sidebar-toggle');
  var sidebar = document.getElementById('sidebar');
  var overlay = document.getElementById('sidebar-overlay');
  if (!toggle || !sidebar) return;

  var FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function isOpen() {
    return toggle.getAttribute('aria-expanded') === 'true';
  }

  function openSidebar() {
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', window.GC.t['sidebar.toggle_close'] || 'Close navigation menu');
    sidebar.classList.add('open');
    if (overlay) overlay.classList.add('visible');
    document.body.style.overflow = 'hidden';
    var first = sidebar.querySelector(FOCUSABLE);
    if (first) first.focus();
  }

  function closeSidebar() {
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', window.GC.t['sidebar.toggle_open'] || 'Open navigation menu');
    sidebar.classList.remove('open');
    if (overlay) overlay.classList.remove('visible');
    document.body.style.overflow = '';
    toggle.focus();
  }

  toggle.addEventListener('click', function() {
    if (isOpen()) closeSidebar();
    else openSidebar();
  });

  if (overlay) {
    overlay.addEventListener('click', function() {
      if (isOpen()) closeSidebar();
    });
  }

  sidebar.addEventListener('click', function(e) {
    if (e.target.closest('.nav-item')) {
      if (isOpen()) closeSidebar();
    }
  });

  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && isOpen()) {
      closeSidebar();
    }
  });

  document.addEventListener('keydown', function(e) {
    if (e.key !== 'Tab' || !isOpen()) return;

    var focusable = Array.from(sidebar.querySelectorAll(FOCUSABLE));
    focusable.unshift(toggle);
    if (focusable.length === 0) return;

    var first = focusable[0];
    var last = focusable[focusable.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  var mq = window.matchMedia('(min-width: 901px)');
  function handleResize(e) {
    if (e.matches && isOpen()) {
      closeSidebar();
      document.body.style.overflow = '';
    }
  }
  if (mq.addEventListener) mq.addEventListener('change', handleResize);
  else if (mq.addListener) mq.addListener(handleResize);
})();

// ─── ?action=add ─────────────────────────────────────────
// /peers?action=add and /routes?action=add (dashboard header, quick search)
// open the page's add dialog.
(function () {
  // Handle ?action=add on page load
  var params = new URLSearchParams(window.location.search);
  if (params.get('action') === 'add') {
    setTimeout(function () {
      var peerBtn = document.getElementById('btn-add-peer');
      var routeBtn = document.getElementById('zn-add-domain');
      if (peerBtn && window.location.pathname === '/peers') peerBtn.click();
      if (routeBtn && window.location.pathname === '/routes') routeBtn.click();
    }, 500);
    // Clean URL
    history.replaceState(null, '', window.location.pathname);
  }
})();

// ─── Toast Notifications ─────────────────────────
window.showToast = function(message, type) {
  type = type || 'success';
  var toast = document.createElement('div');
  toast.className = 'toast toast-' + type;
  toast.textContent = message;
  document.body.appendChild(toast);
  // Trigger animation
  requestAnimationFrame(function() {
    toast.classList.add('toast-visible');
  });
  setTimeout(function() {
    toast.classList.remove('toast-visible');
    setTimeout(function() { toast.remove(); }, 300);
  }, 4000);
};

console.log('%cGateControl', 'font-size:16px;font-weight:bold;color:#0a6e4f');

// ─── Dark/light mode toggle (#theme-btn in the topbar) ──────
// window.GCTheme is the one place that switches and stores the colour scheme;
// the topbar button and the profile page's segmented control both use it.
(function () {
  var html = document.documentElement;
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  function stored() { try { return localStorage.getItem('gc-theme-mode'); } catch (e) { return null; } }
  function get() { return html.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }
  function set(mode) {
    var next = mode === 'light' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
    try { localStorage.setItem('gc-theme-mode', next); } catch (e) { /* ignore */ }
  }
  window.GCTheme = { get: get, set: set };
  mq.addEventListener('change', function (e) {
    if (!stored()) html.setAttribute('data-theme', e.matches ? 'dark' : 'light');
  });
  var btn = document.getElementById('theme-btn');
  if (btn) btn.addEventListener('click', function () { set(get() === 'dark' ? 'light' : 'dark'); });
})();

// ─── WireGuard state pill (#wg-status in the topbar) ──────
// Text and colour always change together. The dashboard pushes its own
// readings through GC.setWgState; every other page asks /wg/status once a
// minute while the tab is visible.
(function () {
  var el = document.getElementById('wg-status');
  window.GC = window.GC || {};
  window.GC.setWgState = function (running) {
    if (!el) return;
    var on = running !== false;
    el.classList.toggle('inactive', !on);
    var label = el.querySelector('.topbar-status-text');
    var text = on ? el.dataset.on : el.dataset.off;
    if (label && text) label.textContent = text;
    el.title = text || '';
  };
  if (!el || document.getElementById('db-traffic-rate')) return; // dashboard reports itself
  function refresh() {
    if (document.hidden) return;
    fetch('/api/v1/wg/status', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && typeof d.running === 'boolean') window.GC.setWgState(d.running); })
      .catch(function () { /* keep the last known state */ });
  }
  refresh();
  setInterval(refresh, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
})();

// ─── Sidebar "Support-Pakete" badge ──────────────────────
// A device just sent a support bundle (events.js forwards the activity
// stream as gc:activity): one more bundle nobody opened yet. The inbox page
// (support-inbox.js) sets the exact count from its API answer.
(function () {
  document.addEventListener('gc:activity', function (e) {
    var d = (e && e.detail) || {};
    if (d.eventType !== 'support_bundle_uploaded') return;
    var b = document.getElementById('sb-nav-badge');
    if (!b) return;
    var n = (parseInt(b.textContent, 10) || 0) + 1;
    b.textContent = String(n);
    b.hidden = false;
    var tpl = (window.GC && GC.t && GC.t['support_bundles.nav_badge']) || '';
    if (tpl) b.title = tpl.split('{{count}}').join(String(n));
  });
})();
