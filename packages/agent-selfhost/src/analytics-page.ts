// Built-in self-contained analytics dashboard served at /ui/analytics.
// Inline CSS/JS/SVG only: no external fonts, scripts, images or CDNs.
import { APP_VERSION } from '../../worker-cf/src/runtime/version.ts'

export const ANALYTICS_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Always-On Analytics</title>
<style>
:root {
  --bg: #f5f6f8;
  --surface: #ffffff;
  --surface-2: #eef1f5;
  --ink: #161b22;
  --muted: #5c6775;
  --line: #dce1e8;
  --grid: #e6e9ef;
  --accent: #5f4cfe;
  --shadow: 0 1px 2px rgba(15, 23, 42, .06);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --surface-2: #1e2530;
    --ink: #e6edf3;
    --muted: #93a1b0;
    --line: #2a3340;
    --grid: #212a35;
    --accent: #a89cff;
    --shadow: none;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; font-size: 14px; line-height: 1.45; }
a { color: var(--accent); }
.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border-bottom: 1px solid var(--line); background: var(--surface); }
.brand { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.brand h1 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.2px; }
.badge { display: inline-block; padding: 2px 8px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.top-links { display: flex; gap: 14px; font-size: 13px; }
main { max-width: 1280px; margin: 0 auto; padding: 16px 20px 40px; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 16px; }
.range-group, .group-toggle { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.group-toggle { padding-left: 8px; }
.toolbar-label { color: var(--muted); font-size: 12px; margin-right: 4px; }
button { font: inherit; color: var(--ink); background: transparent; border: 0; border-radius: 6px; padding: 5px 10px; cursor: pointer; font-size: 13px; }
button:hover { background: var(--surface-2); }
button.active { background: var(--accent); color: #fff; }
@media (prefers-color-scheme: dark) { button.active { color: #101010; } }
#refresh { border: 1px solid var(--line); background: var(--surface); padding: 5px 12px; }
.status { color: var(--muted); font-size: 12px; margin-left: auto; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 16px; }
.card { display: flex; flex-direction: column; gap: 3px; padding: 14px; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; box-shadow: var(--shadow); min-width: 0; }
.card-label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; }
.card-value { font-size: 22px; font-weight: 650; letter-spacing: -0.3px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.card-sub { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
.panel { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 14px; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; box-shadow: var(--shadow); }
.panel.wide { grid-column: 1 / -1; }
.panel-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
.panel-head h2 { margin: 0; font-size: 14px; font-weight: 650; }
.panel-note { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.chart { width: 100%; min-height: 80px; }
.chart svg { display: block; width: 100%; height: auto; }
.empty { margin: 18px 0; color: var(--muted); font-size: 13px; text-align: center; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; color: var(--muted); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; flex: none; }
.grid-line { stroke: var(--grid); stroke-width: 1; }
.axis-line { stroke: var(--line); stroke-width: 1; }
.axis-label { fill: var(--muted); font-size: 10px; font-family: inherit; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { padding: 7px 10px; border-bottom: 1px solid var(--line); text-align: left; white-space: nowrap; }
th { color: var(--muted); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover { background: var(--surface-2); }
</style>
</head>
<body>
<header class="top">
  <div class="brand">
    <h1>Always-On Analytics</h1>
    <span class="badge" id="version-badge">v${APP_VERSION}</span>
  </div>
  <nav class="top-links" aria-label="Links">
    <a href="/">Home</a>
    <a href="/chats">Chats</a>
  </nav>
</header>
<main>
  <section class="toolbar">
    <div class="range-group" id="range-buttons" role="group" aria-label="Time range">
      <button type="button" data-range="1h">1h</button>
      <button type="button" data-range="24h">24h</button>
      <button type="button" data-range="7d" class="active">7d</button>
      <button type="button" data-range="30d">30d</button>
      <button type="button" data-range="90d">90d</button>
    </div>
    <div class="group-toggle" id="group-toggle" role="group" aria-label="Chart grouping">
      <span class="toolbar-label">Charts by</span>
      <button type="button" data-grouping="model" class="active">Model</button>
      <button type="button" data-grouping="agent">Agent</button>
    </div>
    <button type="button" id="refresh">Refresh</button>
    <span class="status" id="status" role="status">Loading…</span>
  </section>
  <section class="cards" id="cards" aria-live="polite"></section>
  <section class="grid">
    <article class="panel">
      <header class="panel-head"><h2>CPU usage</h2><span class="panel-note" id="cpu-note"></span></header>
      <div class="chart" id="chart-cpu"></div>
    </article>
    <article class="panel">
      <header class="panel-head"><h2>Memory usage</h2><span class="panel-note" id="mem-note"></span></header>
      <div class="legend" id="memory-legend"></div>
      <div class="chart" id="chart-memory"></div>
    </article>
    <article class="panel">
      <header class="panel-head"><h2>Disk usage</h2><span class="panel-note" id="disk-note"></span></header>
      <div class="chart" id="chart-disk"></div>
    </article>
    <article class="panel wide">
      <header class="panel-head"><h2 id="tokens-title">Token usage by model</h2><span class="panel-note" id="tokens-note"></span></header>
      <div class="legend" id="tokens-legend"></div>
      <div class="chart" id="chart-tokens"></div>
    </article>
    <article class="panel wide">
      <header class="panel-head"><h2 id="requests-title">Request volume by model</h2><span class="panel-note" id="requests-note"></span></header>
      <div class="legend" id="requests-legend"></div>
      <div class="chart" id="chart-requests"></div>
    </article>
    <article class="panel wide">
      <header class="panel-head"><h2>Tokens per agent</h2><span class="panel-note" id="agents-note"></span></header>
      <div class="table-wrap" id="agents-table"></div>
    </article>
  </section>
</main>
<script>
(function () {
  'use strict';
  var PALETTE = ['#f48120', '#ef4444', '#3b82f6', '#8b5cf6', '#eab308', '#14b8a6', '#ec4899', '#22c55e', '#f97316', '#06b6d4', '#a855f7', '#84cc16'];
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var CHART_W = 720;
  var CHART_H = 220;
  var PAD = { left: 58, right: 16, top: 16, bottom: 30 };
  var PLOT_W = CHART_W - PAD.left - PAD.right;
  var PLOT_H = CHART_H - PAD.top - PAD.bottom;
  var state = { range: '7d', grouping: 'model', data: null, loading: false, credits: null, creditsLoading: false, timer: null };

  function byId(id) { return document.getElementById(id); }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function svg(tag, attrs) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (var key in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, key) && attrs[key] !== undefined && attrs[key] !== null) {
          node.setAttribute(key, String(attrs[key]));
        }
      }
    }
    return node;
  }
  function svgText(content, attrs) {
    var node = svg('text', attrs);
    node.textContent = String(content);
    return node;
  }
  function pad2(value) { return value < 10 ? '0' + value : String(value); }
  function fmtNum(value) {
    var n = Number(value) || 0;
    var abs = Math.abs(n);
    if (abs >= 1e9) return (n / 1e9).toFixed(abs >= 1e10 ? 0 : 1).replace(/\\.0$/, '') + 'B';
    if (abs >= 1e6) return (n / 1e6).toFixed(abs >= 1e7 ? 0 : 1).replace(/\\.0$/, '') + 'M';
    if (abs >= 1e3) return (n / 1e3).toFixed(abs >= 1e4 ? 0 : 1).replace(/\\.0$/, '') + 'K';
    return String(Math.round(n));
  }
  function fmtBytes(bytes) {
    var n = Number(bytes) || 0;
    if (Math.abs(n) < 1024) return Math.round(n) + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var value = n / 1024;
    var index = 0;
    while (Math.abs(value) >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
    var digits = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
    return value.toFixed(digits).replace(/\\.0+$/, '') + ' ' + units[index];
  }
  function fmtPct(value) { return (Number(value) || 0).toFixed(1) + '%'; }
  function fmtUsd(value) {
    var n = Number(value);
    if (!isFinite(n)) return '—';
    return '$' + n.toFixed(2);
  }
  function fmtDuration(ms) {
    var n = Number(ms) || 0;
    if (n < 1000) return Math.round(n) + ' ms';
    return (n / 1000).toFixed(1).replace(/\\.0$/, '') + ' s';
  }
  function timeLabel(ms, rangeKey) {
    var d = new Date(Number(ms) || 0);
    if (rangeKey === '1h' || rangeKey === '24h') return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return (d.getMonth() + 1) + '/' + d.getDate();
  }
  function formatDateTime(ms) {
    var d = new Date(Number(ms) || 0);
    if (isNaN(d.getTime())) return '—';
    return pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function bucketLabel(ms) {
    var n = Number(ms) || 0;
    if (n >= 86400000) return (n / 86400000) + 'd';
    if (n >= 3600000) return (n / 3600000) + 'h';
    if (n >= 60000) return (n / 60000) + 'm';
    return (n / 1000) + 's';
  }
  function niceMax(value) {
    if (!(value > 0)) return 1;
    var exponent = Math.floor(Math.log(value) / Math.LN10);
    var power = Math.pow(10, exponent);
    var fraction = value / power;
    var nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
    return nice * power;
  }
  function xForTime(ts, from, to) {
    var span = to - from;
    if (!(span > 0)) return PAD.left;
    var ratio = (ts - from) / span;
    if (ratio < 0) ratio = 0;
    if (ratio > 1) ratio = 1;
    return PAD.left + ratio * PLOT_W;
  }
  function svgRoot(label) {
    var root = svg('svg', { viewBox: '0 0 ' + CHART_W + ' ' + CHART_H, role: 'img', 'aria-label': label });
    return root;
  }
  function drawGrid(root, yMax, yFormat) {
    for (var i = 0; i <= 4; i += 1) {
      var value = yMax * (i / 4);
      var y = PAD.top + PLOT_H - (value / yMax) * PLOT_H;
      root.appendChild(svg('line', { x1: PAD.left, y1: y, x2: PAD.left + PLOT_W, y2: y, class: 'grid-line' }));
      root.appendChild(svgText(yFormat(value), { x: PAD.left - 8, y: y + 4, 'text-anchor': 'end', class: 'axis-label' }));
    }
    root.appendChild(svg('line', { x1: PAD.left, y1: PAD.top + PLOT_H, x2: PAD.left + PLOT_W, y2: PAD.top + PLOT_H, class: 'axis-line' }));
  }
  function renderLegend(container, items) {
    if (!container) return;
    clear(container);
    for (var i = 0; i < items.length; i += 1) {
      var item = el('span', 'legend-item');
      var swatch = el('span', 'swatch');
      swatch.style.background = items[i].color;
      item.appendChild(swatch);
      item.appendChild(el('span', null, items[i].label));
      container.appendChild(item);
    }
  }
  function card(label, value, sub, sub2) {
    var node = el('div', 'card');
    node.appendChild(el('span', 'card-label', label));
    node.appendChild(el('span', 'card-value', value));
    node.appendChild(el('span', 'card-sub', sub));
    if (sub2) node.appendChild(el('span', 'card-sub', sub2));
    return node;
  }
  function numCell(value) {
    var cell = el('td', 'num', fmtNum(value));
    cell.title = String(Math.round(Number(value) || 0));
    return cell;
  }
  function applyMeta(data) {
    var badge = byId('version-badge');
    var build = data.build ? String(data.build) : '';
    var shortBuild = build.length > 12 ? build.slice(0, 12) : build;
    var text = 'v' + (data.version || '?');
    if (shortBuild) text += ' · ' + shortBuild;
    badge.textContent = text;
    badge.title = build || text;
  }
  function renderCards(data) {
    var host = byId('cards');
    clear(host);
    var latest = data.system ? data.system.latest : null;
    var stats = (data.system && data.system.stats) || {};
    var totals = (data.tokens && data.tokens.totals) || {};
    host.appendChild(card('CPU', latest ? fmtPct(latest.cpu_pct) : '—', 'avg ' + fmtPct(stats.cpu_avg) + ' · max ' + fmtPct(stats.cpu_max)));
    host.appendChild(card('Memory RSS', latest ? fmtBytes(latest.rss_bytes) : '—', 'avg ' + fmtBytes(stats.rss_avg) + ' · max ' + fmtBytes(stats.rss_max)));
    var diskUsed = latest ? latest.disk_used_bytes : stats.disk_used_bytes;
    var diskTotal = latest ? latest.disk_total_bytes : stats.disk_total_bytes;
    var diskPct = diskTotal > 0 ? (diskUsed / diskTotal) * 100 : 0;
    host.appendChild(card('Disk', diskTotal > 0 ? fmtPct(diskPct) : '—', fmtBytes(diskUsed) + ' of ' + fmtBytes(diskTotal)));
    host.appendChild(card(
      'Tokens',
      fmtNum(totals.total_tokens || 0),
      'prompt ' + fmtNum(totals.prompt_tokens || 0) + ' · completion ' + fmtNum(totals.completion_tokens || 0),
      fmtNum(totals.requests || 0) + ' requests · ' + fmtNum(totals.agents || 0) + ' agents · ' + fmtNum(totals.models || 0) + ' models'
    ));
    var credits = state.credits;
    if (credits && credits.applicable === true) {
      var available = credits.available === true;
      var sub = available
        ? 'total ' + fmtUsd(credits.total_credits) + ' · used ' + fmtUsd(credits.total_usage)
        : (credits.error === 'not_configured' ? 'Not configured' : 'Unavailable');
      var sub2 = null;
      if (available && credits.fetched_at) {
        var fetched = new Date(String(credits.fetched_at));
        if (!isNaN(fetched.getTime())) sub2 = 'updated ' + pad2(fetched.getHours()) + ':' + pad2(fetched.getMinutes());
      }
      host.appendChild(card('OpenRouter Credit', available ? fmtUsd(credits.remaining_credits) : '—', sub, sub2));
    }
  }
  function drawLineChart(containerId, range, series, lines, yOptions) {
    var host = byId(containerId);
    clear(host);
    if (!series || !series.length) {
      host.appendChild(el('p', 'empty', 'No samples recorded in this range yet.'));
      return;
    }
    var maxValue = 0;
    for (var s = 0; s < series.length; s += 1) {
      for (var l = 0; l < lines.length; l += 1) {
        var value = Number(lines[l].value(series[s])) || 0;
        if (value > maxValue) maxValue = value;
      }
    }
    var yMax = niceMax(maxValue);
    if (yOptions && yOptions.floor && yMax < yOptions.floor) yMax = yOptions.floor;
    var yFormat = yOptions && yOptions.format ? yOptions.format : fmtNum;
    var root = svgRoot(yOptions && yOptions.label ? yOptions.label : 'chart');
    drawGrid(root, yMax, yFormat);
    var from = Number(range.from) || 0;
    var to = Number(range.to) || from + 1;
    var count = 4;
    for (var t = 0; t <= count; t += 1) {
      var labelTime = from + (to - from) * (t / count);
      var x = PAD.left + (t / count) * PLOT_W;
      var anchor = t === 0 ? 'start' : t === count ? 'end' : 'middle';
      root.appendChild(svgText(timeLabel(labelTime, range.key), { x: x, y: CHART_H - 8, 'text-anchor': anchor, class: 'axis-label' }));
    }
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var points = [];
      for (var p = 0; p < series.length; p += 1) {
        var pointValue = Number(line.value(series[p])) || 0;
        points.push({
          x: xForTime(Number(series[p].bucket) || 0, from, to),
          y: PAD.top + PLOT_H - (pointValue / yMax) * PLOT_H,
          value: pointValue,
          bucket: Number(series[p].bucket) || 0
        });
      }
      if (!points.length) continue;
      if (line.area && points.length > 1) {
        var bottom = PAD.top + PLOT_H;
        var areaPoints = points.map(function (pt) { return pt.x + ',' + pt.y; });
        areaPoints.push(points[points.length - 1].x + ',' + bottom);
        areaPoints.push(points[0].x + ',' + bottom);
        root.appendChild(svg('polygon', { points: areaPoints.join(' '), fill: line.color, 'fill-opacity': '0.14' }));
      }
      var d = '';
      for (var q = 0; q < points.length; q += 1) d += (q === 0 ? 'M' : 'L') + points[q].x.toFixed(1) + ' ' + points[q].y.toFixed(1);
      if (points.length === 1) {
        root.appendChild(svg('circle', { cx: points[0].x, cy: points[0].y, r: 3, fill: line.color }));
      } else {
        root.appendChild(svg('path', { d: d, fill: 'none', stroke: line.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      }
      for (var k = 0; k < points.length; k += 1) {
        var dot = svg('circle', { cx: points[k].x, cy: points[k].y, r: 2.2, fill: line.color });
        var title = svg('title');
        title.textContent = line.label + ' · ' + timeLabel(points[k].bucket, range.key) + ' — ' + yFormat(points[k].value);
        dot.appendChild(title);
        root.appendChild(dot);
      }
    }
    host.appendChild(root);
  }
  function buildGroups(rows, grouping) {
    var bucketSet = {};
    var map = {};
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var key = grouping === 'agent' ? String(row.agent_id || '') : String(row.model || '');
      var name = grouping === 'agent' ? String(row.agent_name || row.agent_id || '') : String(row.model || '(unknown)');
      var bucket = Number(row.bucket) || 0;
      var tokens = (Number(row.prompt_tokens) || 0) + (Number(row.completion_tokens) || 0);
      var requests = Number(row.requests) || 0;
      bucketSet[bucket] = true;
      if (!map[key]) map[key] = { key: key, name: name, values: {}, requests: {}, total: 0, requestTotal: 0 };
      var group = map[key];
      if (grouping === 'agent' && row.agent_name) group.name = String(row.agent_name);
      group.values[bucket] = (group.values[bucket] || 0) + tokens;
      group.requests[bucket] = (group.requests[bucket] || 0) + requests;
      group.total += tokens;
      group.requestTotal += requests;
    }
    var buckets = Object.keys(bucketSet).map(Number).sort(function (a, b) { return a - b; });
    var groups = Object.keys(map).map(function (key) { return map[key]; });
    groups.sort(function (a, b) { return b.total - a.total || a.name.localeCompare(b.name); });
    for (var g = 0; g < groups.length; g += 1) groups[g].color = PALETTE[g % PALETTE.length];
    return { buckets: buckets, groups: groups };
  }
  function drawStackedBars(containerId, legendId, range, buckets, groups, field, yFormat, emptyText) {
    var host = byId(containerId);
    var legend = byId(legendId);
    clear(host);
    renderLegend(legend, groups.map(function (group) { return { label: group.name, color: group.color }; }));
    if (!buckets.length || !groups.length) {
      host.appendChild(el('p', 'empty', emptyText));
      return;
    }
    var maxTotal = 0;
    for (var b = 0; b < buckets.length; b += 1) {
      var total = 0;
      for (var g = 0; g < groups.length; g += 1) total += Number(groups[g][field][buckets[b]]) || 0;
      if (total > maxTotal) maxTotal = total;
    }
    var yMax = niceMax(maxTotal);
    var root = svgRoot(containerId);
    drawGrid(root, yMax, yFormat);
    var slot = PLOT_W / buckets.length;
    var barWidth = Math.max(1, Math.min(slot * 0.72, 48));
    var labelStep = Math.max(1, Math.ceil(buckets.length / 6));
    for (var i = 0; i < buckets.length; i += 1) {
      var bucket = buckets[i];
      var x = PAD.left + i * slot + (slot - barWidth) / 2;
      var cursor = PAD.top + PLOT_H;
      for (var j = 0; j < groups.length; j += 1) {
        var group = groups[j];
        var value = Number(group[field][bucket]) || 0;
        if (!(value > 0)) continue;
        var height = (value / yMax) * PLOT_H;
        var y = cursor - height;
        var rect = svg('rect', { x: x.toFixed(2), y: y.toFixed(2), width: barWidth.toFixed(2), height: Math.max(0.5, height).toFixed(2), fill: group.color, rx: barWidth > 7 ? 1.5 : 0 });
        var title = svg('title');
        title.textContent = group.name + ' · ' + timeLabel(bucket, range.key) + ' — ' + yFormat(value) + (field === 'requests' ? ' requests' : ' tokens');
        rect.appendChild(title);
        root.appendChild(rect);
        cursor = y;
      }
      if (i % labelStep === 0 || i === buckets.length - 1) {
        var labelX = PAD.left + (i + 0.5) * slot;
        root.appendChild(svgText(timeLabel(bucket, range.key), { x: labelX, y: CHART_H - 8, 'text-anchor': 'middle', class: 'axis-label' }));
      }
    }
    host.appendChild(root);
  }
  function renderSystemCharts(data) {
    var range = data.range;
    var series = (data.system && data.system.series) || [];
    byId('cpu-note').textContent = 'avg · ' + bucketLabel(range.system_bucket_ms) + ' buckets';
    drawLineChart('chart-cpu', range, series, [
      { label: 'CPU', color: '#5f4cfe', value: function (point) { return Number(point.cpu_avg) || 0; }, area: true }
    ], { floor: 100, format: fmtPct, label: 'CPU usage over time' });
    renderLegend(byId('memory-legend'), [
      { label: 'RSS', color: '#3b82f6' },
      { label: 'Heap used', color: '#8b5cf6' }
    ]);
    byId('mem-note').textContent = 'RSS and heap · ' + bucketLabel(range.system_bucket_ms) + ' buckets';
    drawLineChart('chart-memory', range, series, [
      { label: 'RSS', color: '#3b82f6', value: function (point) { return (Number(point.rss_avg) || 0) / 1048576; }, area: true },
      { label: 'Heap used', color: '#8b5cf6', value: function (point) { return (Number(point.heap_used_avg) || 0) / 1048576; } }
    ], { format: function (value) { return (Math.round(value) + ' MB'); }, label: 'Memory usage over time' });
    var latest = data.system ? data.system.latest : null;
    byId('disk-note').textContent = latest
      ? fmtBytes(latest.disk_used_bytes) + ' used of ' + fmtBytes(latest.disk_total_bytes)
      : 'no disk sample yet';
    drawLineChart('chart-disk', range, series, [
      {
        label: 'Disk used',
        color: '#f48120',
        area: true,
        value: function (point) {
          var total = Number(point.disk_total_avg) || 0;
          return total > 0 ? ((Number(point.disk_used_avg) || 0) / total) * 100 : 0;
        }
      }
    ], { floor: 100, format: fmtPct, label: 'Disk usage over time' });
  }
  function renderTokenCharts(data) {
    var range = data.range;
    var tokens = data.tokens || {};
    var grouping = state.grouping === 'agent' ? 'agent' : 'model';
    var label = grouping === 'agent' ? 'agent' : 'model';
    byId('tokens-title').textContent = 'Token usage by ' + label;
    byId('requests-title').textContent = 'Request volume by ' + label;
    var rows = grouping === 'agent' ? (tokens.series_by_agent || []) : (tokens.series || []);
    var built = buildGroups(rows, grouping);
    var bucketText = bucketLabel(range.token_bucket_ms) + ' buckets';
    byId('tokens-note').textContent = 'stacked · ' + bucketText;
    byId('requests-note').textContent = 'stacked · ' + bucketText;
    drawStackedBars('chart-tokens', 'tokens-legend', range, built.buckets, built.groups, 'values', fmtNum, 'No token usage recorded in this range yet.');
    drawStackedBars('chart-requests', 'requests-legend', range, built.buckets, built.groups, 'requests', fmtNum, 'No requests recorded in this range yet.');
  }
  function renderAgentsTable(data) {
    var host = byId('agents-table');
    clear(host);
    var agents = (data.tokens && data.tokens.agents) || [];
    var sorted = agents.slice().sort(function (a, b) {
      return (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0) || String(a.agent_id || '').localeCompare(String(b.agent_id || ''));
    });
    byId('agents-note').textContent = sorted.length ? (sorted.length + (sorted.length === 1 ? ' agent' : ' agents')) : '';
    if (!sorted.length) {
      host.appendChild(el('p', 'empty', 'No token usage recorded in this range yet.'));
      return;
    }
    var table = el('table');
    var thead = el('thead');
    var headRow = el('tr');
    var headings = ['Agent', 'Models', 'Requests', 'Prompt tokens', 'Completion tokens', 'Total tokens', 'Avg duration', 'Last used'];
    for (var h = 0; h < headings.length; h += 1) {
      var th = el('th', h >= 2 && h <= 6 ? 'num' : null, headings[h]);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody');
    for (var i = 0; i < sorted.length; i += 1) {
      var agent = sorted[i];
      var row = el('tr');
      row.appendChild(el('td', null, agent.agent_name || agent.agent_id));
      row.appendChild(el('td', null, (agent.models || []).join(', ') || '—'));
      row.appendChild(numCell(agent.requests));
      row.appendChild(numCell(agent.prompt_tokens));
      row.appendChild(numCell(agent.completion_tokens));
      row.appendChild(numCell(agent.total_tokens));
      row.appendChild(el('td', 'num', fmtDuration(agent.avg_duration_ms)));
      row.appendChild(el('td', null, formatDateTime(agent.last_used_at)));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    host.appendChild(table);
  }
  function renderAll(data) {
    applyMeta(data);
    renderCards(data);
    renderSystemCharts(data);
    renderTokenCharts(data);
    renderAgentsTable(data);
  }
  function setStatus(text) { byId('status').textContent = text; }
  function updateActive(container, attr, value) {
    var buttons = container.querySelectorAll('button[' + attr + ']');
    for (var i = 0; i < buttons.length; i += 1) {
      if (buttons[i].getAttribute(attr) === value) buttons[i].className = 'active';
      else buttons[i].className = '';
    }
  }
  function loadCredits() {
    if (state.creditsLoading) return;
    state.creditsLoading = true;
    fetch('/ui/analytics/api/credits', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (response) {
        if (!response.ok) return null;
        return response.json();
      })
      .then(function (credits) {
        state.credits = credits && credits.applicable === true ? credits : null;
        if (state.data) renderCards(state.data);
      })
      .catch(function () {
        state.credits = null;
        if (state.data) renderCards(state.data);
      })
      .then(function () { state.creditsLoading = false; });
  }
  function load() {
    if (state.loading) return;
    state.loading = true;
    setStatus('Loading…');
    loadCredits();
    var url = '/ui/analytics/api/overview?range=' + encodeURIComponent(state.range);
    fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (response) {
        if (!response.ok) {
          return response.json().catch(function () { return null; }).then(function (body) {
            var message = body && body.message ? body.message : ('Request failed (' + response.status + ')');
            throw new Error(message);
          });
        }
        return response.json();
      })
      .then(function (data) {
        state.data = data;
        renderAll(data);
        setStatus('Updated ' + new Date().toLocaleTimeString());
      })
      .catch(function (error) {
        setStatus('Error: ' + (error && error.message ? error.message : String(error)));
      })
      .then(function () { state.loading = false; });
  }
  function stopRefresh() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }
  function scheduleRefresh() {
    stopRefresh();
    if (document.visibilityState === 'visible') {
      state.timer = setInterval(function () {
        if (document.visibilityState === 'visible') load();
      }, 30000);
    }
  }
  function setRange(range) {
    if (!range || range === state.range) return;
    state.range = range;
    updateActive(byId('range-buttons'), 'data-range', range);
    load();
  }
  function setGrouping(grouping) {
    if (!grouping || grouping === state.grouping) return;
    state.grouping = grouping;
    updateActive(byId('group-toggle'), 'data-grouping', grouping);
    if (state.data && state.data.tokens) renderTokenCharts(state.data);
  }
  function bindControls() {
    var rangeButtons = byId('range-buttons').querySelectorAll('button[data-range]');
    for (var i = 0; i < rangeButtons.length; i += 1) {
      rangeButtons[i].addEventListener('click', function (event) {
        setRange(event.currentTarget.getAttribute('data-range'));
      });
    }
    var groupingButtons = byId('group-toggle').querySelectorAll('button[data-grouping]');
    for (var j = 0; j < groupingButtons.length; j += 1) {
      groupingButtons[j].addEventListener('click', function (event) {
        setGrouping(event.currentTarget.getAttribute('data-grouping'));
      });
    }
    byId('refresh').addEventListener('click', function () { load(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        load();
        scheduleRefresh();
      } else {
        stopRefresh();
      }
    });
  }
  bindControls();
  load();
  scheduleRefresh();
})();
</script>
</body>
</html>`
