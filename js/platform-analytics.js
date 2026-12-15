/* ============================================================
   Platform control room — Live Analytics.

   A self-contained view for platform.html. Reads the aggregated
   telemetry API; renders pure strings; no framework, no chart
   library. Exposed on window because the page's nav is classic JS:
     renderAnalytics(), setAnalyticsRange(range), _loadLiveStrip()
   ============================================================ */
(function () {
  'use strict';

  var RANGE = '24h';
  var TIMER = null;
  var LOAD_SEQ = 0;
  var PANEL_SEQ = 0;
  /* Smoke-checklist ticks live here, not in the DOM: the 30s refresh
     rewrites innerHTML, and an uncontrolled checkbox would silently
     untick itself mid-release. */
  var SMOKE_CHECKED = {};
  function setSmokeCheck(key, on) { SMOKE_CHECKED[key] = !!on; }

  var nf = new Intl.NumberFormat('en-KE');

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) {
    var n = Number(v);
    return Number.isFinite(n) ? nf.format(Math.round(n)) : '—';
  }
  /* Null means "the counter query failed", not zero - never let a degraded
     payload format as a healthy 0 in this view. */
  function numOrDash(v) { return v === null || v === undefined ? '—' : num(v); }
  /* Only real objects inside the arrays: one null row must not throw out of
     view() and blank the whole Live Analytics page. */
  function rowList(v) {
    return Array.isArray(v) ? v.filter(function (x) { return x && typeof x === 'object'; }) : [];
  }
  function pct(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '—';
    if (n > 0 && n < 0.01) return '<0.01%';
    if (n > 0 && n < 1) return (Math.round(n * 100) / 100) + '%';
    return (Math.round(n * 10) / 10) + '%';
  }
  function ago(iso) {
    if (!iso) return 'never';
    var t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return 'never';
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }
  /* The Error Log panel in this same page tells operators that IDs are
     masked. Keep the domain/prefix so a probing campaign is still
     recognisable, drop the identifying middle. */
  function maskId(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    var at = s.indexOf('@');
    if (at > 0) return s.charAt(0) + '***' + s.slice(at);
    if (s.length <= 3) return s.charAt(0) + '***';
    return s.slice(0, 2) + '***' + s.slice(-1);
  }
  function timeLabel(t, range) {
    var d = new Date(t);
    if (range === '24h') return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (range === '7d') return d.toLocaleDateString([], { weekday: 'short', hour: '2-digit' });
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  }
  function avg(a) {
    return a.length ? a.reduce(function (s, v) { return s + v; }, 0) / a.length : 0;
  }
  function trend(points, pick, invert) {
    var vals = (points || []).map(function (p) { return Number(pick(p)) || 0; });
    if (vals.length < 4) return '';
    var mid = Math.floor(vals.length / 2);
    var a = avg(vals.slice(0, mid));
    var b = avg(vals.slice(mid));
    if (!a) return '';
    var d = Math.round(((b - a) / a) * 100);
    if (!d) return '<span class="pa-cmd-delta flat">flat</span>';
    var bad = invert ? d > 0 : d < 0;
    return '<span class="pa-cmd-delta ' + (bad ? 'up' : 'down') + '">' +
      (d > 0 ? '▲' : '▼') + ' ' + Math.abs(d) + '%</span>';
  }

  /* ── Chart primitives ───────────────────────────────────── */
  var chartId = 0;
  function chart(points, pick, color) {
    var vals = (points || []).map(function (p) { return Number(pick(p)) || 0; });
    var n = vals.length;
    if (n < 2) return '<div class="pa-cmd-chart-empty">Collecting history…</div>';
    var max = Math.max(1, Math.max.apply(null, vals));
    var id = 'paGrad' + (++chartId);
    var coords = vals.map(function (v, i) {
      return ((i / (n - 1)) * 100).toFixed(2) + ',' + (30 - (v / max) * 26).toFixed(2);
    });
    var last = coords[coords.length - 1].split(',');
    return '<svg class="pa-cmd-chart-svg" viewBox="0 0 100 34" preserveAspectRatio="none">' +
      '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="' + color + '" stop-opacity=".38"/>' +
      '<stop offset="1" stop-color="' + color + '" stop-opacity="0"/>' +
      '</linearGradient></defs>' +
      [8, 16, 24].map(function (y) {
        return '<line x1="0" y1="' + y + '" x2="100" y2="' + y + '" stroke="rgba(148,163,184,.12)" stroke-width=".35"/>';
      }).join('') +
      '<polygon points="0,34 ' + coords.join(' ') + ' 100,34" fill="url(#' + id + ')"/>' +
      '<polyline points="' + coords.join(' ') + '" fill="none" stroke="' + color + '" stroke-width="1.2" vector-effect="non-scaling-stroke"/>' +
      '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="1.2" fill="' + color + '"/>' +
      '</svg>';
  }

  function mini(points, pick, color) {
    var vals = (points || []).map(function (p) { return Number(pick(p)) || 0; });
    var n = vals.length;
    if (n < 2) return '<div class="pa-cmd-mini-empty"></div>';
    var max = Math.max(1, Math.max.apply(null, vals));
    var coords = vals.map(function (v, i) {
      return ((i / (n - 1)) * 100).toFixed(2) + ',' + (16 - (v / max) * 14).toFixed(2);
    }).join(' ');
    return '<svg class="pa-cmd-mini" viewBox="0 0 100 18" preserveAspectRatio="none">' +
      '<polyline points="' + coords + '" fill="none" stroke="' + color + '" stroke-width="1" vector-effect="non-scaling-stroke"/>' +
      '</svg>';
  }

  function gauge(label, value, max, unit, hint) {
    var v = Number(value);
    var p = Number.isFinite(v) && max > 0 ? Math.min(100, Math.round((v / max) * 100)) : 0;
    var color = p >= 90 ? '#f97066' : p >= 70 ? '#fdb022' : '#32d583';
    var r = 16;
    var c = 2 * Math.PI * r;
    var off = c * (1 - p / 100);
    return '<div class="pa-cmd-gauge">' +
      '<svg viewBox="0 0 40 40" class="pa-cmd-ring">' +
      '<circle cx="20" cy="20" r="' + r + '" fill="none" stroke="rgba(16,24,40,.10)" stroke-width="3"/>' +
      '<circle cx="20" cy="20" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="3" stroke-linecap="round" ' +
      'stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 20 20)"/>' +
      '<text x="20" y="21.5" text-anchor="middle" fill="#101828" font-size="7.5" font-weight="700">' + p + '%</text>' +
      '</svg>' +
      '<div class="pa-cmd-gauge-body"><div class="pa-cmd-gauge-label">' + esc(label) + '</div>' +
      '<div class="pa-cmd-gauge-value">' + (Number.isFinite(v) ? num(v) + (unit || '') : '—') + '</div>' +
      '<div class="pa-cmd-gauge-hint">' + hint + '</div></div></div>';
  }

  function kpi(opts) {
    return '<div class="pa-cmd-kpi ' + (opts.tone || '') + '">' +
      '<div class="pa-cmd-kpi-label">' + esc(opts.label) + (opts.delta || '') + '</div>' +
      '<div class="pa-cmd-kpi-value">' + opts.value + (opts.unit ? '<span>' + opts.unit + '</span>' : '') + '</div>' +
      '<div class="pa-cmd-kpi-sub">' + opts.sub + '</div>' +
      (opts.spark || '') +
      '</div>';
  }

  function barRow(label, value, max, meta, danger) {
    var p = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
    return '<div class="pa-cmd-bar-row">' +
      '<div class="pa-cmd-bar-top"><span class="pa-cmd-bar-label" title="' + esc(label) + '">' + esc(label) + '</span>' +
      '<span class="pa-cmd-bar-value">' + num(value) + '</span></div>' +
      '<div class="pa-cmd-bar-track"><div class="pa-cmd-bar-fill ' + (danger ? 'danger' : '') + '" style="width:0" data-w="' + p + '"></div></div>' +
      '<div class="pa-cmd-bar-meta">' + meta + '</div>' +
      '</div>';
  }

  function panel(title, right, body, className, anchorId) {
    /* A <section> without an accessible name maps to generic, so the panel
       titles were only visual. Unique id per render keeps aria-labelledby
       valid after every 30 s refresh. anchorId is the stable deep-link
       target (/platform#backups, #health ...), separate from that unique id. */
    var id = 'pa-panel-' + (++PANEL_SEQ);
    return '<section' + (anchorId ? ' id="' + esc(anchorId) + '"' : '') + ' class="pa-cmd-panel ' + (className || '') + '" aria-labelledby="' + id + '">' +
      '<header class="pa-cmd-panel-head"><h3 id="' + id + '">' + title + '</h3><span>' + (right || '') + '</span></header>' +
      body + '</section>';
  }

  /* Security pulse (PR #59). Null means the counter query failed - show a
     dash, never a healthy-looking 0, and label the panel degraded. */
  function securityPanel(sec) {
    if (!sec) {
      return panel('Security posture', 'unavailable',
        '<div class="pa-cmd-empty">Security counters could not be loaded. The rest of this page is unaffected.</div>',
        '', 'pa-cmd-sec-panel');
    }
    var sd    = sec.degraded === true;
    var lock  = sec.lockouts || {};
    var sess  = sec.sessions || {};
    var audit = sec.audit || {};
    var inc   = sec.incidents || {};
    var v     = numOrDash;
    var tile = function (label, value, sub, tone) {
      return '<div class="pa-cmd-sec-tile ' + (tone || '') + '">' +
        '<div class="pa-cmd-sec-label">' + esc(label) + '</div>' +
        '<div class="pa-cmd-sec-value">' + value + '</div>' +
        '<div class="pa-cmd-sec-sub">' + sub + '</div>' +
        '</div>';
    };
    var lockedTone = Number(lock.lockedNow) > 0 ? 'warn' : '';
    var auditTone  = Number(audit.critical24h) > 0 ? 'danger'
                   : Number(audit.warn24h) > 0 ? 'warn' : '';
    var top = (sec.topTargetedAccounts || [])[0];
    return panel('Security posture', sd ? 'degraded' : 'last 24 h',
      '<div class="pa-cmd-sec-grid">' +
        tile('Locked now', v(lock.lockedNow), v(lock.trackedAccounts) + ' tracked account' + (Number(lock.trackedAccounts) === 1 ? '' : 's'), lockedTone) +
        tile('Failed logins · 24 h', v(lock.failed24h), v(lock.lockouts24h) + ' lockout' + (Number(lock.lockouts24h) === 1 ? '' : 's') + ' · ' + v(lock.failed7d) + ' in 7 d') +
        tile('Active sessions', v(sess.active), v(sess.revoked24h) + ' revoked · 24 h') +
        tile('Audit events · 24 h', v(audit.events24h), v(audit.critical24h) + ' critical · ' + v(audit.warn24h) + ' warn', auditTone) +
      '</div>' +
      '<div class="pa-cmd-sec-foot">' +
        '<span>' + v(inc.open) + ' open incident' + (Number(inc.open) === 1 ? '' : 's') + '</span>' +
        (top && top.loginId ? '<span title="' + esc(maskId(top.loginId)) + '">Top target ' + esc(maskId(top.loginId)) + ' · ' + num(top.count) + '</span>' : '') +
      '</div>' +
      (sd ? '<div class="pa-cmd-sec-note">Partial data - a dash means the counter query failed, not zero.</div>' : ''),
      '', 'pa-cmd-sec-panel');
  }

  /* Latest nightly backup per school (PR #59). Same status vocabulary as the
     API: ok | stale | failed | shrunk | never. */
  function backupsPanel(bkp) {
    if (!bkp) {
      return panel('Latest backups', 'unavailable',
        '<div class="pa-cmd-empty">Backup status could not be loaded. The rest of this page is unaffected.</div>',
        '', 'pa-cmd-bkp-panel');
    }
    var s = bkp.summary || {};
    var dash = function (n) { return n === null || n === undefined ? '—' : num(n); };
    /* The API sorts by recency, so the newest 6 are the healthiest 6: a
       "never" school (no lastRunAt) sorts last and never appears. The list
       exists to show red rows, so rank by status first, then recency. */
    var rank = { never: 0, failed: 1, shrunk: 2, stale: 3, ok: 4 };
    var rows = (bkp.backups || []).slice().sort(function (a, b) {
      var ra = rank[a.status] == null ? 5 : rank[a.status];
      var rb = rank[b.status] == null ? 5 : rank[b.status];
      if (ra !== rb) return ra - rb;
      return new Date(b.lastRunAt || 0) - new Date(a.lastRunAt || 0);
    }).slice(0, 6).map(function (b) {
      var st = b.status || 'never';
      var meta = st === 'never'
        ? 'no successful run recorded'
        : ago(b.lastSuccessAt || b.lastRunAt) + ' · ' + (b.filename || '—');
      return '<div class="pa-cmd-bkp-row">' +
        '<div class="pa-cmd-bkp-top">' +
          '<span class="pa-cmd-bkp-name" title="' + esc(b.schoolName) + '">' + esc(b.schoolName) + '</span>' +
          '<span class="pa-cmd-bkp-badge ' + esc(st) + '">' + esc(st) + '</span>' +
        '</div>' +
        '<div class="pa-cmd-bkp-meta" title="' + esc(b.filename || '') + '">' + esc(meta) + '</div>' +
        '</div>';
    }).join('');
    if (!rows) rows = '<div class="pa-cmd-empty">No backup runs recorded yet.</div>';
    var storage = bkp.storage && bkp.storage.cloud ? 'cloud' : 'local';
    return panel('Latest backups', dash(s.ok) + ' of ' + dash(s.schools) + ' current',
      '<div class="pa-cmd-bkp-sum">' +
        '<span><b>' + dash(s.ok) + '</b> current</span>' +
        '<span><b>' + dash(s.stale) + '</b> stale</span>' +
        '<span><b>' + dash(s.shrunk) + '</b> shrunk</span>' +
        '<span><b>' + dash(s.never) + '</b> never</span>' +
        '<span><b>' + dash(s.failed) + '</b> failed</span>' +
      '</div>' +
      '<div class="pa-cmd-bkp-list">' + rows + '</div>' +
      '<div class="pa-cmd-bkp-foot"><span>' + storage + ' storage</span><span>last run ' + ago(s.lastRunAt) + '</span></div>',
      '', 'pa-cmd-bkp-panel');
  }

  /* ── Operational health ──────────────────────────────────────────
     Folded in from the retired /platform/console: the console's Health,
     Integrity, Compliance, Release-history and smoke-checklist sections
     now live here, on the same ops/health + ops/certs reads. Optional
     fetches like security/backups: a null payload shows an unavailable
     panel instead of blanking the rest of Live Analytics. */
  var OPS_VERDICTS = {
    CERTIFIED:          { tone: 'ok',     label: 'Platform Certified' },
    WARNINGS:           { tone: 'warn',   label: 'Warnings Present' },
    ATTENTION_REQUIRED: { tone: 'danger', label: 'Attention Required' },
  };
  function statusTone(status) {
    if (status === 'ok' || status === 'healthy') return 'ok';
    if (status === 'warn' || status === 'warning' || status === 'skipped') return 'warn';
    if (status === 'error' || status === 'critical' || status === 'failed' || status === 'blocked') return 'danger';
    return 'skip';
  }
  function checkRow(check) {
    var status = check.status || 'skipped';
    var tone = statusTone(status);
    var right = status === 'ok' ? 'OK'
      : status === 'skipped' ? 'SKIP'
      : status === 'error' ? 'ERROR'
      : Number(check.count) > 0 ? num(check.count) + ' found'
      : String(status).toUpperCase();
    var detail = check.detail || check.skippedReason || check.error || '';
    var samples = (check.samples || []).slice(0, 3).join(', ');
    return '<div class="pa-cmd-check-row ' + tone + '">' +
      '<span class="pa-cmd-check-dot" aria-hidden="true"></span>' +
      '<div class="pa-cmd-check-body">' +
        '<div class="pa-cmd-check-label">' + esc(check.label || check.id || '') + '</div>' +
        (detail ? '<div class="pa-cmd-check-detail">' + esc(detail) + '</div>' : '') +
        (samples ? '<div class="pa-cmd-check-samples">Examples: ' + esc(samples) + '</div>' : '') +
      '</div>' +
      '<span class="pa-cmd-check-status ' + tone + '">' + esc(right) + '</span>' +
      '</div>';
  }
  function opsTile(label, value, sub, tone) {
    return '<div class="pa-cmd-sec-tile ' + (tone || '') + '">' +
      '<div class="pa-cmd-sec-label">' + esc(label) + '</div>' +
      '<div class="pa-cmd-sec-value">' + value + '</div>' +
      '<div class="pa-cmd-sec-sub">' + esc(sub) + '</div>' +
      '</div>';
  }
  function opsVerdictPanel(rep, certs) {
    if (!rep) {
      return panel('Operational health', 'unavailable',
        '<div class="pa-cmd-empty">Platform health checks could not be loaded. The rest of this page is unaffected.</div>',
        '', 'pa-cmd-health-panel');
    }
    var h    = (rep.health && typeof rep.health === 'object') ? rep.health : {};
    var i    = (rep.integrity && typeof rep.integrity === 'object') ? rep.integrity : {};
    var comp = (rep.compliance && typeof rep.compliance === 'object') ? rep.compliance : {};
    var hs = h.summary || {};
    var isum = i.summary || {};
    var csum = comp.summary || {};
    var issues = (Number(isum.critical) || 0) + (Number(isum.warn) || 0);
    /* fullReport catches a throwing engine as { error } and keeps its own
       verdict derived from the surviving summaries - which reads CERTIFIED.
       An engine that did not run is never a pass. */
    var failed = [h.error ? 'health' : null, i.error ? 'integrity' : null, comp.error ? 'compliance' : null].filter(Boolean);
    var verdict = String(rep.verdict || '');
    var vm = failed.length
      ? { tone: 'danger', label: 'Attention Required' }
      : (OPS_VERDICTS[verdict] || { tone: 'warn', label: verdict ? verdict.replace(/_/g, ' ').toLowerCase() : 'Unknown' });
    var healthTone = h.error ? 'danger' : Number(hs.down) > 0 ? 'danger' : Number(hs.degraded) > 0 ? 'warn' : 'ok';
    var intTone    = i.error ? 'danger' : Number(isum.critical) > 0 ? 'danger' : Number(isum.warn) > 0 ? 'warn' : 'ok';
    var compTone   = comp.error ? 'danger' : Number(csum.failed) > 0 ? 'danger' : Number(csum.warned) > 0 ? 'warn' : 'ok';
    var certList = Array.isArray(certs) ? rowList(certs) : null;
    var certCount = certList ? certList.length : null;
    var latest = certList && certList[0]
      ? 'Latest v' + (certList[0].version || '?')
      : (certList ? 'No history' : 'unavailable');
    var whenRaw = rep.generatedAt ? new Date(rep.generatedAt).getTime() : NaN;
    var when = Number.isFinite(whenRaw) ? new Date(whenRaw).toLocaleString() : '—';
    var healthVal = h.error ? 'ERROR' : esc(String(h.overall || '—').toUpperCase());
    var healthSub = h.error ? 'engine failed' : num(hs.healthy) + '/' + num(hs.total) + ' checks healthy';
    var intVal = i.error ? 'ERROR' : issues > 0 ? num(issues) + ' issue' + (issues === 1 ? '' : 's') : 'CLEAN';
    var intSub = i.error ? 'engine failed' : num(isum.ok) + ' of ' + num(isum.total) + ' rules clean';
    var compVal = comp.error ? 'ERROR'
      : (comp.score == null || !Number.isFinite(Number(comp.score)) ? '—' : num(comp.score) + '%');
    var compSub = comp.error ? 'engine failed'
      : (csum.passed == null && csum.total == null ? '—' : num(csum.passed) + '/' + num(csum.total) + ' checks passed');
    return panel('Operational health', esc(vm.label),
      '<div class="pa-cmd-verdict ' + vm.tone + '">' +
        '<div>' +
          '<div class="pa-cmd-verdict-title">' + esc(vm.label) + '</div>' +
          '<div class="pa-cmd-verdict-meta">' + esc(when) +
            (rep.durationMs ? ' · ' + num(rep.durationMs) + ' ms' : '') +
            (rep.version ? ' · v' + esc(rep.version) : '') +
            (failed.length ? ' · engine failed: ' + esc(failed.join(', ')) : '') + '</div>' +
        '</div>' +
        '<span class="pa-cmd-state ' + vm.tone + '">' +
          esc(failed.length ? 'ENGINE ERROR' : (verdict ? verdict.replace(/_/g, ' ') : '—')) + '</span>' +
      '</div>' +
      '<div class="pa-cmd-ops-tiles">' +
        opsTile('Health', healthVal, healthSub, healthTone) +
        opsTile('Integrity', intVal, intSub, intTone) +
        opsTile('Compliance', compVal, compSub, compTone) +
        opsTile('Releases', certCount == null ? '—' : num(certCount) + ' cert' + (certCount === 1 ? '' : 's'),
          latest, 'skip') +
      '</div>',
      '', 'pa-cmd-health-panel');
  }
  function healthChecksPanel(rep) {
    if (!rep) {
      return panel('Health checks', 'unavailable', '<div class="pa-cmd-empty">Health checks could not be loaded.</div>',
        '', 'pa-cmd-health-checks-panel');
    }
    var h = (rep.health && typeof rep.health === 'object') ? rep.health : {};
    var checks = rowList(h.checks);
    if (h.error && !checks.length) {
      return panel('Health checks', 'error',
        '<div class="pa-cmd-sec-note">Health engine failed: ' + esc(String(h.error)) + '</div>',
        '', 'pa-cmd-health-checks-panel');
    }
    var sum = h.summary || {};
    var rows = checks.map(checkRow).join('');
    if (!rows) rows = '<div class="pa-cmd-empty">No health checks returned.</div>';
    return panel('Health checks', num(sum.healthy) + '/' + num(sum.total) + ' healthy', rows, '', 'pa-cmd-health-checks-panel');
  }
  function integrityPanel(rep) {
    if (!rep) {
      return panel('Integrity rules', 'unavailable', '<div class="pa-cmd-empty">Integrity rules could not be loaded.</div>',
        '', 'pa-cmd-integrity-panel');
    }
    var i = (rep.integrity && typeof rep.integrity === 'object') ? rep.integrity : {};
    var rules = rowList(i.rules);
    if (i.error && !rules.length) {
      return panel('Integrity rules', 'error',
        '<div class="pa-cmd-sec-note">Integrity engine failed: ' + esc(String(i.error)) + '</div>',
        '', 'pa-cmd-integrity-panel');
    }
    var sum = i.summary || {};
    var issues = (Number(sum.critical) || 0) + (Number(sum.warn) || 0);
    var rows = rules.map(function (rule) {
      return checkRow({
        label: rule.label, status: rule.status, count: rule.count,
        samples: rule.samples, detail: rule.skippedReason, error: rule.error,
      });
    }).join('');
    if (!rows) rows = '<div class="pa-cmd-empty">No integrity rules returned.</div>';
    return panel('Integrity rules', issues > 0 ? num(issues) + ' issue' + (issues === 1 ? '' : 's') : 'clean', rows, '', 'pa-cmd-integrity-panel');
  }
  function compliancePanel(rep) {
    if (!rep) {
      return panel('Compliance checks', 'unavailable', '<div class="pa-cmd-empty">Compliance checks could not be loaded.</div>',
        '', 'pa-cmd-compliance-panel');
    }
    var c = (rep.compliance && typeof rep.compliance === 'object') ? rep.compliance : {};
    var checks = rowList(c.checks);
    if (c.error && !checks.length) {
      return panel('Compliance checks', 'error',
        '<div class="pa-cmd-sec-note">Compliance engine failed: ' + esc(String(c.error)) + '</div>',
        '', 'pa-cmd-compliance-panel');
    }
    var rows = checks.map(checkRow).join('');
    if (!rows) rows = '<div class="pa-cmd-empty">No compliance checks returned.</div>';
    var scoreText = c.score == null || !Number.isFinite(Number(c.score)) ? '—' : num(c.score) + '%';
    return panel('Compliance checks', scoreText, rows, '', 'pa-cmd-compliance-panel');
  }
  function releasesPanel(certs) {
    if (certs == null) {
      return panel('Release history', 'unavailable', '<div class="pa-cmd-empty">Release history could not be loaded.</div>', '', 'pa-cmd-release-panel');
    }
    certs = rowList(certs);
    if (!certs.length) {
      return panel('Release history', '0 releases',
        '<div class="pa-cmd-empty">No certificates recorded yet. Run <code>npm run platform:release-cert</code> after each deploy to build release history.</div>',
        '', 'pa-cmd-release-panel');
    }
    var rows = certs.slice(0, 15).map(function (cert) {
      var v = String(cert.verdict || '');
      var tone = v === 'CERTIFIED' ? 'ok' : (v === 'ATTENTION_REQUIRED' || v === 'WARNINGS') ? 'warn' : 'danger';
      var coverage = cert.gates && cert.gates.rbac && cert.gates.rbac.coverage;
      var commit = cert.commit || {};
      var certDate = cert.generatedAt && Number.isFinite(new Date(cert.generatedAt).getTime())
        ? new Date(cert.generatedAt).toLocaleDateString() : null;
      var meta = [
        commit.short ? esc(commit.short) : null,
        coverage != null ? 'RBAC ' + esc(pct(coverage)) : null,
        cert.changes && cert.changes.hasMigration ? 'migration' : null,
        certDate ? esc(certDate) : null,
      ].filter(Boolean).join(' · ');
      return '<div class="pa-cmd-cert-row">' +
        '<div class="pa-cmd-cert-top">' +
          '<span class="pa-cmd-cert-ver">v' + esc(cert.version || '?') + '</span>' +
          '<span class="pa-cmd-state ' + tone + '">' + esc(v ? v.replace(/_/g, ' ') : '—') + '</span>' +
        '</div>' +
        (commit.message ? '<div class="pa-cmd-cert-msg">' + esc(commit.message) + '</div>' : '') +
        '<div class="pa-cmd-cert-meta">' + meta + '</div>' +
        '</div>';
    }).join('');
    return panel('Release history', num(certs.length) + ' release' + (certs.length === 1 ? '' : 's'), rows, '', 'pa-cmd-release-panel');
  }
  var SMOKE_ITEMS = [
    ['auth', 'Can log in as admin, teacher, parent and student?'],
    ['shell', 'Dashboard loads with no console errors?'],
    ['students', 'Students list opens and search returns results?'],
    ['attend', 'Attendance can be submitted for today?'],
    ['finance', 'Finance invoice can be created and receipted?'],
    ['exams', 'Exam marks can be entered and saved?'],
    ['reports', 'Report card PDF downloads with correct student data?'],
    ['parent', 'Parent portal shows attendance and results?'],
    ['student', 'Student portal shows dashboard?'],
    ['logout', 'Logout clears session and redirects to login?'],
  ];
  function smokePanel() {
    var rows = SMOKE_ITEMS.map(function (it) {
      return '<label class="pa-cmd-smoke-row">' +
        '<input type="checkbox" data-smoke="' + esc(it[0]) + '"' + (SMOKE_CHECKED[it[0]] ? ' checked' : '') +
        ' onchange="setSmokeCheck(\'' + esc(it[0]) + '\', this.checked)">' +
        '<span>' + esc(it[1]) + '</span></label>';
    }).join('');
    return panel('Pre-release smoke checklist', 'staging',
      '<p class="pa-cmd-hint">Run against staging before every production deployment.</p>' +
      '<div class="pa-cmd-smoke-list">' + rows + '</div>', '', 'pa-cmd-smoke-panel');
  }

  function skeleton() {
    var tiles = '';
    for (var i = 0; i < 8; i++) tiles += '<div class="pa-cmd-skel-tile"></div>';
    return '<div class="pa-cmd pa-cmd-loading">' +
      '<div class="pa-cmd-skel-head"></div>' +
      '<div class="pa-cmd-kpis">' + tiles + '</div>' +
      '<div class="pa-cmd-grid"><div class="pa-cmd-skel-panel"></div><div class="pa-cmd-skel-panel"></div></div>' +
      '<div class="pa-cmd-grid"><div class="pa-cmd-skel-panel tall"></div><div class="pa-cmd-skel-panel tall"></div></div>' +
      '</div>';
  }

  function errorView(message) {
    return '<div class="pa-cmd pa-cmd-loading">' +
      '<div class="pa-cmd-error">' +
      '<div class="pa-cmd-error-icon">◌</div>' +
      '<h2>The meters are warming up</h2>' +
      '<p>Telemetry starts collecting on the first authenticated request after deploy. ' +
      'If this stays empty, check that <code>PLATFORM_TELEMETRY</code> is not set to <code>off</code>.</p>' +
      '<p class="pa-cmd-error-detail">' + esc(message || '') + '</p>' +
      '<button class="pa-cmd-btn primary" onclick="renderAnalytics()">Try again</button>' +
      '</div></div>';
  }

  /* ── Data ───────────────────────────────────────────────── */
  /* A 401 here is not a telemetry problem — it means the platform
     session cookie expired (or was cleared) while this tab stayed open.
     The rest of the console handles that in platform.html's api()
     helper, which locks the screen; this module used its own fetch and
     only knew "non-OK", so an expired session rendered a "warming up"
     error card with "→ 401" and left the console unlocked. Hand off to
     the same lock screen and throw a marker the catches below skip. */
  function sessionExpired() {
    try {
      if (typeof window._showLogin === 'function') {
        window._showLogin('Your session has expired. Please sign in again.');
      }
    } catch (e) { /* lock screen unavailable — still stop painting data */ }
    var err = new Error('PLATFORM_SESSION_EXPIRED');
    err.sessionExpired = true;
    return err;
  }

  function get(path) {
    return fetch(path, { credentials: 'include' }).then(function (r) {
      if (r.status === 401) throw sessionExpired();
      if (!r.ok) throw new Error(path + ' → ' + r.status);
      return r.json();
    }).then(function (j) { return j.data; });
  }

  /* Optional panels: their failure must not blank the whole Live Analytics
     view. A platform-session 401 still propagates - get() has already handed
     off to the lock screen. */
  function optional(path) {
    return get(path).catch(function (e) {
      if (e && e.sessionExpired) throw e;
      return null;
    });
  }

  /* /api/ops/health runs the full ops report (integrity aggregations + a
     synchronous RBAC scan of server/routes). Do not run that every 30 s
     while the tab is open: fetch on first load / explicit Refresh, reuse
     the result for 5 minutes, then refresh again. */
  var OPS_CACHE = { health: null, certs: null, at: 0 };
  function fetched(range, freshOps) {
    range = range || RANGE;
    var loadOps = !!freshOps || !OPS_CACHE.at || (Date.now() - OPS_CACHE.at > 5 * 60 * 1000);
    var base = Promise.all([
      get('/api/platform/analytics/overview'),
      get('/api/platform/analytics/history?range=' + range),
      get('/api/platform/analytics/system'),
      get('/api/platform/analytics/errors?range=' + range),
      optional('/api/ops/security/stats'),
      optional('/api/ops/backups/latest'),
    ]);
    if (!loadOps) {
      return base.then(function (d) {
        d.push(OPS_CACHE.health, OPS_CACHE.certs);
        return d;
      });
    }
    return Promise.all([
      base,
      optional('/api/ops/health'),
      optional('/api/ops/certs?limit=30'),
    ]).then(function (all) {
      var d = all[0];
      var health = all[1];
      var certs = all[2];
      OPS_CACHE = {
        health: (health && typeof health === 'object') ? health : null,
        certs: Array.isArray(certs) ? certs : null,
        at: Date.now(),
      };
      d.push(OPS_CACHE.health, OPS_CACHE.certs);
      return d;
    });
  }

  /* ── Main view ──────────────────────────────────────────── */
  /* `range` is the range the data was actually fetched for, captured at
     request time. Reading the mutable RANGE here let an in-flight 24h
     response paint under 7d headings after a range switch. */
  function view(d, range) {
    range = range || RANGE;
    var o = d[0] || {};
    var h = d[1] || {};
    var sys = d[2] || {};
    var errors = d[3] || [];
    var sec = d[4] || null;
    var bkp = d[5] || null;
    var rep = (d[6] && typeof d[6] === 'object') ? d[6] : null;
    var certs = Array.isArray(d[7]) ? rowList(d[7]) : null;
    var health = sys.health || o.system || {};
    var tel = sys.telemetry || o.telemetry || {};
    var points = h.points || [];
    var users = explainsUsers(o);
    var traffic = o.traffic || {};
    var modules = (o.modules || []).slice(0, 7);
    var slow = (o.slowRoutes || []).slice(0, 7);
    var schools = (o.schools || []).slice(0, 7);
    var errs = (errors || []).slice(0, 7);
    var maxModule = Math.max(1, Math.max.apply(null, modules.map(function (m) { return m.requests || 0; })));
    var maxSlow = Math.max(1, Math.max.apply(null, slow.map(function (r) { return r.p95 || 0; })));
    var maxSchool = Math.max(1, Math.max.apply(null, schools.map(function (s) { return s.requests || 0; })));
    var liveBySchool = {};
    (o.users && o.users.bySchool || []).forEach(function (s) { liveBySchool[s.schoolId] = s.count; });
    var p95 = Number(traffic.p95) || 0;
    var rangeRequests = points.reduce(function (s, p) { return s + (Number(p.requests) || 0); }, 0);
    var rangeErrors5 = points.reduce(function (s, p) { return s + (Number(p.errors5) || 0); }, 0);
    var rangeErrors4 = points.reduce(function (s, p) { return s + (Number(p.errors4) || 0); }, 0);
    var rangeErrRate = rangeRequests ? (rangeErrors5 / rangeRequests) * 100 : 0;
    var lastAt = points.length ? timeLabel(points[points.length - 1].t, range) : '';

    var rangeBtn = function (r, label) {
      return '<button class="' + (range === r ? 'active' : '') + '" aria-pressed="' + (range === r) + '" onclick="setAnalyticsRange(\'' + r + '\')">' + label + '</button>';
    };

    var moduleBars = modules.map(function (m) {
      var danger = Number(m.errorRate) >= 1;
      var meta = num(m.schools) + ' school' + (m.schools === 1 ? '' : 's') +
        ' · p95 ' + num(m.p95) + ' ms · 5xx ' + num(m.errors5);
      return barRow(m.module, m.requests, maxModule, meta, danger);
    }).join('');
    if (!moduleBars) moduleBars = '<div class="pa-cmd-empty">No module traffic yet.</div>';

    var slowRows = slow.map(function (r) {
      var danger = Number(r.errorRate) >= 1;
      return barRow(r.route, r.p95, maxSlow,
        num(r.requests) + ' req · 5xx ' + num(r.errors5) + ' · ' + pct(r.errorRate), danger);
    }).join('');
    if (!slowRows) slowRows = '<div class="pa-cmd-empty">Nothing slow enough to rank yet.</div>';

    var schoolRows = schools.map(function (s) {
      var live = liveBySchool[s.schoolId] || 0;
      return barRow(s.name, s.requests, maxSchool,
        num(live) + ' online · p95 ' + num(s.p95) + ' ms · ' + pct(s.errorRate),
        Number(s.errorRate) >= 1);
    }).join('');
    if (!schoolRows) schoolRows = '<div class="pa-cmd-empty">No school traffic yet.</div>';

    var errorRows = errs.map(function (e) {
      var bad = Number(e.errors5) > 0;
      return '<div class="pa-cmd-error-row ' + (bad ? 'bad' : '') + '">' +
        '<span class="pa-cmd-error-route" title="' + esc(e.route) + '">' + esc(e.route) + '</span>' +
        '<span class="pa-cmd-error-count">' + num(e.errors5) + ' <em>5xx</em></span>' +
        '<span class="pa-cmd-error-count soft">' + num(e.errors4) + ' <em>4xx</em></span>' +
        '<span class="pa-cmd-error-rate">' + pct(e.errorRate) + '</span>' +
        '</div>';
    }).join('');
    if (!errorRows) errorRows = '<div class="pa-cmd-empty">No errors in this window. Good.</div>';

    return '<div class="pa-cmd">' +
      '<header class="pa-cmd-head">' +
        '<div>' +
          '<div class="pa-cmd-eyebrow"><span class="pa-cmd-live"></span> CONTROL ROOM <span class="pa-cmd-sep">/</span> LIVE</div>' +
          '<h2>System pulse</h2>' +
          '<p>Every authenticated request, reduced to a histogram before it ever touches the database.</p>' +
        '</div>' +
        '<div class="pa-cmd-actions">' +
          '<div class="pa-cmd-range" role="group" aria-label="Time range">' + rangeBtn('24h', '24h') + rangeBtn('7d', '7d') + rangeBtn('30d', '30d') + '</div>' +
          '<button class="pa-cmd-btn" onclick="renderAnalytics(true)" title="Refresh now">↻ Refresh</button>' +
        '</div>' +
      '</header>' +

      '<div class="pa-cmd-kpis">' +
        kpi({
          label: 'Active now',
          value: num(o.users && o.users.now),
          sub: num(o.users && o.users.m15) + ' in 15 min · ' + num(o.users && o.users.h1) + ' in 1 h',
          tone: 'violet',
          spark: mini(points, function (p) { return p.requests; }, '#a78bfa'),
        }) +
        kpi({
          label: 'Requests · ' + range,
          value: num(rangeRequests),
          sub: num(traffic.perMinute) + '/min now · ' + num(traffic.requests) + ' last hour',
          delta: trend(points, function (p) { return p.requests; }, false),
          spark: mini(points, function (p) { return p.requests; }, '#818cf8'),
        }) +
        kpi({
          label: 'p95 latency · 1h',
          value: num(p95),
          unit: 'ms',
          sub: 'p50 ' + num(traffic.p50) + ' · p99 ' + num(traffic.p99),
          tone: p95 > 500 ? 'warn' : 'mint',
          delta: trend(points, function (p) { return p.p95; }, true),
          spark: mini(points, function (p) { return p.p95; }, '#2dd4bf'),
        }) +
        kpi({
          label: '5xx error rate · ' + range,
          value: pct(rangeErrRate),
          sub: num(rangeErrors5) + ' server · ' + num(rangeErrors4) + ' client · ' + range,
          tone: rangeErrRate >= 1 ? 'danger' : 'mint',
          delta: trend(points, function (p) { return p.errors5; }, true),
          spark: mini(points, function (p) { return p.errors5; }, '#fb7185'),
        }) +
        kpi({
          label: 'DAU today',
          value: num(o.users && o.users.dauToday),
          sub: 'yesterday ' + num(o.users && o.users.dauYesterday) + ' · 7d avg ' + num(o.users && o.users.dauAvg7),
          tone: 'mint',
        }) +
        kpi({
          label: 'Active schools',
          value: num((o.users && o.users.bySchool || []).length),
          sub: num(modules.length) + ' modules touched',
          tone: 'violet',
        }) +
        kpi({
          label: 'Uptime',
          value: health.uptimeSec ? Math.floor(health.uptimeSec / 3600) + 'h ' + Math.floor((health.uptimeSec % 3600) / 60) + 'm' : '—',
          sub: 'loop ' + (Number.isFinite(Number(health.eventLoopMs)) ? num(health.eventLoopMs) + ' ms' : '—') +
            ' · DB ' + (Number.isFinite(Number(health.dbPingMs)) ? num(health.dbPingMs) + ' ms' : '—'),
          tone: 'slate',
        }) +
        kpi({
          label: 'Telemetry',
          value: tel.enabled === false ? 'OFF' : 'ON',
          sub: 'flush ' + ago(tel.lastFlushAt) + ' · ' + num(tel.bufferedRoutes) + ' buffered',
          tone: tel.enabled === false ? 'danger' : 'slate',
        }) +
      '</div>' +

      '<div class="pa-cmd-grid wide">' +
        panel('Traffic', num(traffic.requests) + ' req · ' + range,
          chart(points, function (p) { return p.requests; }, '#818cf8') +
          '<div class="pa-cmd-axis"><span>' + (points[0] ? timeLabel(points[0].t, range) : '') + '</span><span>' + lastAt + '</span></div>',
          'chart-main') +
        panel('Latency', num(p95) + ' ms p95',
          chart(points, function (p) { return p.p95; }, '#2dd4bf') +
          '<div class="pa-cmd-axis"><span>peak ' + Math.max(0, Math.max.apply(null, points.map(function (p) { return p.p95 || 0; }))) + ' ms</span><span>p50 ' + num(traffic.p50) + ' · p99 ' + num(traffic.p99) + '</span></div>',
          'chart-side') +
      '</div>' +

      '<div class="pa-cmd-grid three">' +
        panel('Modules', num(modules.length) + ' active', moduleBars) +
        panel('Machine room', '30 s sample',
          '<div class="pa-cmd-gauges">' +
          gauge('Heap', health.heapUsedMb, health.heapTotalMb || 1, ' MB',
            num(health.heapUsedMb) + ' of ' + num(health.heapTotalMb) + ' · RSS ' + num(health.rssMb) + ' MB') +
          gauge('Event loop', health.eventLoopMs, 100, ' ms', 'p95 · under 50 ms is healthy') +
          gauge('Mongo', health.dbPingMs, 100, ' ms', health.dbState === 1 ? 'connected' : 'not connected') +
          gauge('Buffer', tel.bufferedRoutes, 2000, '', 'flush ' + ago(tel.lastFlushAt)) +
          '</div>' +
          '<div class="pa-cmd-machine-foot"><span>' + (sys.db ? num(sys.db.objects) + ' docs · ' + num(sys.db.dataSizeMb) + ' MB' : 'DB stats pending') + '</span>' +
          '<span class="' + (tel.flushFailures ? 'bad' : 'good') + '">' + (tel.flushFailures ? '⚠ ' + num(tel.flushFailures) + ' flush failures' : '✓ pipeline healthy') + '</span></div>') +
        panel('Errors', '<button class="pa-cmd-link" onclick="showView(\'errorlog\')">Open log →</button>', errorRows) +
      '</div>' +

      '<div class="pa-cmd-grid wide">' +
        panel('Slowest route families', 'p95 · last hour', slowRows) +
        panel('Schools by load', 'requests · last hour', schoolRows) +
      '</div>' +

      '<div class="pa-cmd-grid wide">' +
        securityPanel(sec) +
        backupsPanel(bkp) +
      '</div>' +

      /* Operational health — the engineering data that used to live only
         on /platform/console. Deep-linkable: #health, #releases, #smoke. */
      '<div class="pa-cmd-grid">' +
        opsVerdictPanel(rep, certs) +
      '</div>' +
      '<div class="pa-cmd-grid wide">' +
        healthChecksPanel(rep) +
        integrityPanel(rep) +
      '</div>' +
      '<div class="pa-cmd-grid wide">' +
        compliancePanel(rep) +
        releasesPanel(certs) +
      '</div>' +
      '<div class="pa-cmd-grid">' +
        smokePanel() +
      '</div>' +

      '<footer class="pa-cmd-foot">' +
        '<span>Generated ' + new Date(o.generatedAt).toLocaleTimeString() + ' · ' + range + ' window</span>' +
        '<span class="pa-cmd-foot-right">' + (users ? users : '') +
        '<span class="pa-cmd-dot ' + (tel.enabled === false ? 'off' : 'on') + '"></span> ' +
        (tel.enabled === false ? 'telemetry off' : 'streaming') + '</span>' +
      '</footer>' +
      '</div>';
  }

  function explainsUsers(o) {
    var roles = Object.keys((o.users && o.users.byRole) || {});
    if (!roles.length) return '';
    return roles.map(function (r) {
      return '<span class="pa-cmd-role">' + esc(r) + ' ' + num(o.users.byRole[r]) + '</span>';
    }).join('');
  }

  function hydrateBars(root) {
    // Bars animate from 0; set the real width on the next frame so the CSS
    // transition is visible without inline animation code in every row.
    var bars = root.querySelectorAll('.pa-cmd-bar-fill[data-w]');
    for (var i = 0; i < bars.length; i++) {
      (function (bar) { bar.style.width = bar.getAttribute('data-w') + '%'; })(bars[i]);
    }
  }

  /* ── Error log ──────────────────────────────────────────── */
  var ERR_RANGE = '24h';
  var ERR_STATUS = 'all';
  var ERR_Q = '';

  function setErrorRange(r) { ERR_RANGE = r; renderErrorLog(); }
  function setErrorStatus(s) { ERR_STATUS = s; renderErrorLog(); }
  function searchErrorLog() {
    var el = document.getElementById('pa-log-q');
    ERR_Q = el ? el.value.trim() : '';
    renderErrorLog();
  }
  function copyError(btn) {
    var raw = btn.getAttribute('data-copy') || '';
    var text = decodeURIComponent(raw);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        btn.textContent = 'Copied ✓';
        setTimeout(function () { btn.textContent = 'Copy diagnostics'; }, 1600);
      }).catch(function () {});
    }
  }

  function renderErrorLog() {
    var el = document.getElementById('pa-content');
    if (!el) return;
    el.innerHTML = skeleton();
    var qs = '?range=' + ERR_RANGE + '&status=' + ERR_STATUS +
      (ERR_Q ? '&q=' + encodeURIComponent(ERR_Q) : '');
    get('/api/platform/analytics/error-log' + qs).then(function (log) {
      var rows = (log && log.rows) || [];
      var retention = (log && log.retentionDays) || 7;
      var capturedSince = log && log.capturedSince;
      var sinceLabel = capturedSince
        ? new Date(capturedSince).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '';
      var count5 = rows.reduce(function (s, r) { return s + (r.status >= 500 ? r.count : 0); }, 0);
      var count4 = rows.reduce(function (s, r) { return s + (r.status < 500 ? r.count : 0); }, 0);
      var rangeBtn = function (r, label) {
        return '<button class="' + (ERR_RANGE === r ? 'active' : '') + '" aria-pressed="' + (ERR_RANGE === r) + '" onclick="setErrorRange(\'' + r + '\')">' + label + '</button>';
      };
      var statusBtn = function (s, label) {
        return '<button class="pa-log-chip ' + (ERR_STATUS === s ? 'active' : '') + '" aria-pressed="' + (ERR_STATUS === s) + '" onclick="setErrorStatus(\'' + s + '\')">' + label + '</button>';
      };
      var rowsHtml = rows.map(function (r) {
        var s = Number(r.status) || 0;
        var cls = s >= 500 ? 's5' : 's4';
        var copy = encodeURIComponent(
          'HTTP ' + s + ' · ' + r.route + '\n' + (r.code || '') + '\n' + (r.message || '') +
          (r.detail && r.detail !== r.message ? '\nexception: ' + r.detail : '') +
          (r.requestId ? '\nrequest: ' + r.requestId : '')
        );
        return '<details class="pa-log-row">' +
          '<summary>' +
            '<span class="pa-log-status ' + cls + '">' + s + '</span>' +
            '<span class="pa-log-route" title="' + esc(r.route) + '">' + esc(r.route) + '</span>' +
            '<span class="pa-log-count">' + num(r.count) + '×</span>' +
            '<span class="pa-log-time">' + ago(r.lastAt) + '</span>' +
          '</summary>' +
          '<div class="pa-log-body">' +
            (r.code ? '<div class="pa-log-code">' + esc(r.code) + '</div>' : '') +
            '<p class="pa-log-message">' + esc(r.message || 'No message was attached to this response.') + '</p>' +
            (r.detail && r.detail !== r.message
              ? '<div class="pa-log-detail"><span>' + (s >= 500 ? 'Server exception' : 'Detail') + '</span><code>' + esc(r.detail) + '</code></div>'
              : '') +
            '<div class="pa-log-meta">first ' + ago(r.firstAt) + ' · last ' + ago(r.lastAt) +
              (r.requestId ? ' · request <code>' + esc(r.requestId) + '</code>' : '') + '</div>' +
            '<button class="pa-cmd-btn pa-log-copy" data-copy="' + esc(copy) + '" onclick="copyError(this)">Copy diagnostics</button>' +
          '</div>' +
          '</details>';
      }).join('');
      if (!rowsHtml) rowsHtml = '<div class="pa-cmd-empty">' + (
        ERR_Q || ERR_STATUS !== 'all'
          ? 'Nothing matches this filter. Try a wider range or clear the search.'
          : 'No error samples in this window. That is the good kind of empty.'
      ) + '</div>';

      el.innerHTML = '<div class="pa-cmd">' +
        '<header class="pa-cmd-head">' +
          '<div>' +
            '<div class="pa-cmd-eyebrow"><span class="pa-cmd-live"></span> ERROR LOG <span class="pa-cmd-sep">/</span> EXACT MESSAGES</div>' +
            '<h2>What actually broke</h2>' +
            '<p>Deduplicated 4xx and 5xx responses with the message the API sent, the request id to trace, and how often it happened. Emails, phone numbers and IDs are masked.</p>' +
          '</div>' +
          '<div class="pa-cmd-actions">' +
            '<div class="pa-cmd-range" role="group" aria-label="Time range">' + rangeBtn('24h', '24h') + rangeBtn('7d', '7d') + rangeBtn('30d', '30d') + '</div>' +
            '<button class="pa-cmd-btn" onclick="renderErrorLog()">↻ Refresh</button>' +
          '</div>' +
        '</header>' +
        '<div class="pa-log-filters">' +
          '<div class="pa-log-chips">' + statusBtn('all', 'All') + statusBtn('4xx', '4xx client') + statusBtn('5xx', '5xx server') + '</div>' +
          '<div class="pa-log-search-wrap"><input id="pa-log-q" class="pa-log-search" aria-label="Filter errors by route, code or message" placeholder="Filter route, code or message…" value="' + esc(ERR_Q) + '" onkeydown="if(event.key===\'Enter\') searchErrorLog()"><button class="pa-cmd-btn" onclick="searchErrorLog()">Search</button></div>' +
        '</div>' +
        '<div class="pa-log-summary"><span><strong>' + num(rows.length) + '</strong> fingerprints</span><span class="bad">' + num(count5) + ' server</span><span class="warn">' + num(count4) + ' client</span><span>' + ERR_RANGE + ' · ' + retention + '-day retention' + (sinceLabel ? ' · capture began ' + esc(sinceLabel) : '') + '</span></div>' +
        '<div class="pa-log-list">' + rowsHtml + '</div>' +
        '<footer class="pa-cmd-foot"><span>Samples are captured after the response is sent, batched once a minute.</span><span class="pa-cmd-foot-right"><span class="pa-cmd-dot on"></span> streaming</span></footer>' +
        '</div>';
    }).catch(function (e) {
      // A 401 already locked the console — don't paint an error card behind it.
      if (e && e.sessionExpired) { el.innerHTML = ''; return; }
      el.innerHTML = errorView(e.message);
    });
  }

  /* ── Entry points ───────────────────────────────────────── */
  function stop() {
    if (TIMER) { clearInterval(TIMER); TIMER = null; }
  }

  function renderAnalytics(forceOps) {
    stop();
    var el = document.getElementById('pa-content');
    if (!el) return;
    el.innerHTML = skeleton();
    window.__platformView = 'analytics';
    /* Every render gets a sequence number and captures its range. A range
       switch starts a new render; the previous requests keep running and
       would otherwise paint their (older, differently-ranged) payload last. */
    var seq = ++LOAD_SEQ;
    var myRange = RANGE;

    function load(first) {
      fetched(myRange, first && forceOps).then(function (d) {
        if (seq !== LOAD_SEQ || window.__platformView !== 'analytics') return;
        el.innerHTML = view(d, myRange);
        hydrateBars(el);
        if (window._applyPendingAnchor) window._applyPendingAnchor();
        if (first) {
          TIMER = setInterval(function () {
            if (window.__platformView === 'analytics') load(false);
          }, 30000);
        }
      }).catch(function (e) {
        if (seq !== LOAD_SEQ) return;
        // A 401 already locked the console - leave the skeleton, not an error card.
        if (e && e.sessionExpired) { el.innerHTML = ''; return; }
        if (window.__platformView === 'analytics') el.innerHTML = errorView(e.message);
      });
    }
    load(true);
  }

  function setAnalyticsRange(r) {
    RANGE = r;
    renderAnalytics();
  }

  function loadLiveStrip() {
    var el = document.getElementById('pa-live-strip');
    if (!el) return;
    el.style.display = '';
    get('/api/platform/analytics/overview').then(function (d) {
      var t = d.traffic || {};
      var u = d.users || {};
      el.innerHTML =
        '<div class="pa-cmd-strip-card"><div class="pa-cmd-strip-label">Active now</div><div class="pa-cmd-strip-value">' + num(u.now) + '</div><div class="pa-cmd-strip-sub">' + num(u.m15) + ' in 15 min</div></div>' +
        '<div class="pa-cmd-strip-card"><div class="pa-cmd-strip-label">Requests / min</div><div class="pa-cmd-strip-value">' + num(t.perMinute) + '</div><div class="pa-cmd-strip-sub">' + num(t.requests) + ' last hour</div></div>' +
        '<div class="pa-cmd-strip-card"><div class="pa-cmd-strip-label">p95 latency</div><div class="pa-cmd-strip-value">' + num(t.p95) + '<span>ms</span></div><div class="pa-cmd-strip-sub">p50 ' + num(t.p50) + ' · p99 ' + num(t.p99) + '</div></div>' +
        '<div class="pa-cmd-strip-card ' + (Number(t.errorRate) >= 1 ? 'bad' : 'good') + '"><div class="pa-cmd-strip-label">5xx error rate</div><div class="pa-cmd-strip-value">' + pct(t.errorRate) + '</div><div class="pa-cmd-strip-sub">' + num(t.errors5) + ' server errors · last hour</div></div>' +
        '<div class="pa-cmd-strip-card link" onclick="showView(\'analytics\')"><div class="pa-cmd-strip-label">Live analytics</div><div class="pa-cmd-strip-link">Open the control room →</div></div>';
    }).catch(function () { el.style.display = 'none'; });
  }

  window.renderAnalytics = renderAnalytics;
  window.setAnalyticsRange = setAnalyticsRange;
  window.renderErrorLog = renderErrorLog;
  window.setErrorRange = setErrorRange;
  window.setErrorStatus = setErrorStatus;
  window.searchErrorLog = searchErrorLog;
  window.copyError = copyError;
  window._loadLiveStrip = loadLiveStrip;
  window.stopAnalyticsTimer = stop;
  window.setSmokeCheck = setSmokeCheck;
})();
