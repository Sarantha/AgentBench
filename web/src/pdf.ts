// A printable PDF report of an experiment's results: summary, Rosetta + Graphify head to head,
// charts and the full tables. Built in the browser with jsPDF (vector text and shapes), and loaded
// only when someone exports, so it adds nothing to the normal page load.
import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';
import {
  ARM_LABEL, addTotals, armSummary, costLabel, costValue, fmtCost, fmtCostNumber, fmtInt, fmtPct, fmtTokens,
  harnessOverhead, tokensOf, type ArmSummary, type CostUnit,
} from './lib';
import { bestIdx, evalWarnings, exportFileBase, headToHeadReport, resultRows } from './report';
import type { ArmKey, Experiment, Totals } from './types';

type RGB = [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

// Same arm colours as the app (styles.css --arm-*), on a light page for printing.
const ARM_COLOR: Record<ArmKey, RGB> = {
  baseline: hex('#3987e5'), rosetta: hex('#d95926'), graphify: hex('#199e70'), both: hex('#c98500'),
};
const INK: RGB = hex('#0f172a');
const MUTED: RGB = hex('#64748b');
const LINE: RGB = hex('#e2e8f0');
const PANEL: RGB = hex('#f8fafc');
const GOOD: RGB = hex('#15803d');
const BAD: RGB = hex('#b91c1c');
const WARN_BG: RGB = hex('#fef3c7');
const WARN_INK: RGB = hex('#92400e');
const TOKEN_PARTS: { key: keyof Pick<Totals, 'input' | 'output' | 'cacheWrite' | 'cacheRead'>; label: string; color: RGB }[] = [
  { key: 'input', label: 'Input', color: hex('#6366f1') },
  { key: 'output', label: 'Output', color: hex('#ec4899') },
  { key: 'cacheWrite', label: 'Cache write', color: hex('#14b8a6') },
  { key: 'cacheRead', label: 'Cache read', color: hex('#94a3b8') },
];

const PAGE_W = 210;
const PAGE_H = 297;
const M = 14; // page margin, mm
const CW = PAGE_W - 2 * M; // content width

/**
 * The built-in PDF fonts only cover the Windows-1252 character set. Replace the few other
 * characters the app uses so nothing prints as a stray symbol.
 */
const WIN1252_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const clean = (s: string) => s
  .replace(/−/g, '-').replace(/≈/g, '~').replace(/→/g, '->').replace(/←/g, '<-').replace(/[✓✔]/g, 'v').replace(/[✗✘]/g, 'x')
  .replace(/[^\u0000-ÿ]/g, (c) => (WIN1252_EXTRA.includes(c) ? c : '?'));

class Report {
  doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  y = M;
  constructor(private exp: Experiment) {}

  color(c: RGB, kind: 'text' | 'fill' | 'draw' = 'text') {
    if (kind === 'text') this.doc.setTextColor(...c);
    else if (kind === 'fill') this.doc.setFillColor(...c);
    else this.doc.setDrawColor(...c);
  }

  font(size: number, style: 'normal' | 'bold' = 'normal', c: RGB = INK) {
    this.doc.setFont('helvetica', style);
    this.doc.setFontSize(size);
    this.color(c);
  }

  text(s: string, x: number, y: number, opts?: Parameters<jsPDF['text']>[3]) {
    this.doc.text(clean(s), x, y, opts);
  }

  /** Wrapped paragraph; returns its height. */
  para(s: string, x: number, y: number, w: number, size = 9, c: RGB = INK, style: 'normal' | 'bold' = 'normal') {
    this.font(size, style, c);
    const lines = this.doc.splitTextToSize(clean(s), w) as string[];
    const lh = size * 0.42;
    this.doc.text(lines, x, y + lh * 0.8);
    return lines.length * lh;
  }

  /** Starts a new page when fewer than `need` mm are left. */
  ensure(need: number) {
    if (this.y + need > PAGE_H - M - 8) { this.doc.addPage(); this.y = M; }
  }

  heading(s: string, sub?: string) {
    this.ensure(sub ? 22 : 16);
    this.y += 4;
    this.font(13, 'bold');
    this.text(s, M, this.y + 4);
    this.y += 7;
    if (sub) { this.y += this.para(sub, M, this.y, CW, 8.5, MUTED) + 1; }
    this.color(LINE, 'draw');
    this.doc.setLineWidth(0.3);
    this.doc.line(M, this.y, M + CW, this.y);
    this.y += 4;
  }

  callout(s: string) {
    this.font(8.5);
    const lines = this.doc.splitTextToSize(clean(s), CW - 8) as string[];
    const h = lines.length * 3.6 + 4;
    this.ensure(h + 2);
    this.color(WARN_BG, 'fill');
    this.doc.roundedRect(M, this.y, CW, h, 1.5, 1.5, 'F');
    this.color(WARN_INK);
    this.doc.text(lines, M + 4, this.y + 5);
    this.y += h + 3;
  }

  // ---------- page furniture ----------
  header() {
    const { doc, exp } = this;
    this.color(INK, 'fill');
    doc.rect(0, 0, PAGE_W, 34, 'F');
    this.font(9, 'bold', hex('#94a3b8'));
    this.text('AGENTBENCH RESULTS', M, 11);
    this.font(18, 'bold', hex('#ffffff'));
    this.text(exp.name, M, 20);
    this.font(8.5, 'normal', hex('#cbd5e1'));
    const meta = [
      `${exp.agent} · ${exp.model}`,
      exp.arms.map((a) => ARM_LABEL[a]).join(' vs '),
      `${exp.features.length} feature${exp.features.length === 1 ? '' : 's'}`,
      `Generated ${new Date().toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`,
    ].join('   |   ');
    this.text(meta, M, 27);
    this.font(7.5, 'normal', hex('#94a3b8'));
    this.text(`Repository: ${exp.sourcePath}`, M, 31.5, { maxWidth: CW });
    this.y = 42;
  }

  footers() {
    const n = this.doc.getNumberOfPages();
    for (let i = 1; i <= n; i++) {
      this.doc.setPage(i);
      this.color(LINE, 'draw');
      this.doc.setLineWidth(0.2);
      this.doc.line(M, PAGE_H - 10, PAGE_W - M, PAGE_H - 10);
      this.font(7.5, 'normal', MUTED);
      this.text(`AgentBench · ${this.exp.name}`, M, PAGE_H - 6);
      this.text(`Page ${i} of ${n}`, PAGE_W - M, PAGE_H - 6, { align: 'right' });
    }
  }

  // ---------- summary tiles ----------
  armTiles(sums: ArmSummary[], unit: CostUnit) {
    const gap = 4;
    const n = sums.length;
    const w = (CW - gap * (n - 1)) / n;
    const h = 34;
    this.ensure(h + 4);
    sums.forEach((s, i) => {
      const x = M + i * (w + gap);
      const tot = addTotals(s.init, s.impl);
      this.color(PANEL, 'fill');
      this.color(LINE, 'draw');
      this.doc.setLineWidth(0.2);
      this.doc.roundedRect(x, this.y, w, h, 2, 2, 'FD');
      this.color(ARM_COLOR[s.arm], 'fill');
      this.doc.rect(x, this.y, w, 1.6, 'F');
      this.font(9.5, 'bold', ARM_COLOR[s.arm]);
      this.text(ARM_LABEL[s.arm], x + 4, this.y + 7);
      const stats: [string, string][] = [
        ['Total tokens', fmtTokens(tokensOf(tot))],
        [unit === 'none' ? 'Implementation tokens' : `Total ${costLabel(unit).toLowerCase()}`, unit === 'none' ? fmtTokens(tokensOf(s.impl)) : fmtCost(tot, unit)],
        ['Accuracy', s.accuracy === null ? 'n/a' : fmtPct(s.accuracy)],
        ['Cases passed', s.total ? `${s.passed} / ${s.total}` : '-'],
      ];
      const colW = (w - 8) / 2;
      stats.forEach(([label, value], j) => {
        const cx = x + 4 + (j % 2) * colW;
        const cy = this.y + 13 + Math.floor(j / 2) * 10.5;
        // Shrink a value or label that would run into the next column (narrow tiles with 3-4 arms).
        const fit = (s: string, size: number, style: 'normal' | 'bold') => {
          this.font(size, style);
          const w = this.doc.getTextWidth(clean(s));
          return w > colW - 2 ? Math.max(6, (size * (colW - 2)) / w) : size;
        };
        this.font(fit(label, 7, 'normal'), 'normal', MUTED);
        this.text(label, cx, cy);
        this.font(fit(value, 11, 'bold'), 'bold');
        this.text(value, cx, cy + 5);
      });
    });
    this.y += h + 4;
  }

  // ---------- charts ----------
  /** Horizontal bar chart with one bar per arm. Returns its height. */
  barChart(x: number, y: number, w: number, title: string, rows: { arm: ArmKey; value: number; display: string }[], max?: number) {
    this.font(9, 'bold');
    this.text(title, x, y + 3.5);
    const labelW = 30;
    const valueW = 22;
    const barW = w - labelW - valueW;
    const top = Math.max(max ?? 0, ...rows.map((r) => r.value), 1e-9);
    const rowH = 7;
    rows.forEach((r, i) => {
      const ry = y + 8 + i * rowH;
      this.font(7.5, 'normal', MUTED);
      this.text(ARM_LABEL[r.arm], x, ry + 3.6, { maxWidth: labelW - 2 });
      this.color(hex('#f1f5f9'), 'fill');
      this.doc.rect(x + labelW, ry, barW, 4.6, 'F');
      this.color(ARM_COLOR[r.arm], 'fill');
      const bw = Math.max(r.value > 0 ? 0.6 : 0, (r.value / top) * barW);
      if (bw > 0) this.doc.rect(x + labelW, ry, bw, 4.6, 'F');
      this.font(7.5, 'bold');
      this.text(r.display, x + labelW + barW + 2, ry + 3.6);
    });
    return 8 + rows.length * rowH + 2;
  }

  /** One stacked bar per arm, showing what the implementation tokens were made of. */
  tokenMix(sums: ArmSummary[]) {
    if (!sums.some((s) => tokensOf(s.impl) > 0)) return; // nothing implemented yet
    const h = 12 + sums.length * 9 + 10;
    this.ensure(h);
    const x = M;
    this.font(9, 'bold');
    this.text('Implementation tokens by type', x, this.y + 3.5);
    this.font(7.5, 'normal', MUTED);
    this.text('Cache reads are the conversation re-sent on every turn, billed at about a tenth of the input price.', x, this.y + 8);
    const labelW = 30;
    const valueW = 22;
    const barW = CW - labelW - valueW;
    const top = Math.max(...sums.map((s) => tokensOf(s.impl)), 1);
    sums.forEach((s, i) => {
      const ry = this.y + 12 + i * 9;
      this.font(7.5, 'normal', MUTED);
      this.text(ARM_LABEL[s.arm], x, ry + 4);
      let cx = x + labelW;
      for (const p of TOKEN_PARTS) {
        const w = (s.impl[p.key] / top) * barW;
        if (w <= 0) continue;
        this.color(p.color, 'fill');
        this.doc.rect(cx, ry, w, 5.5, 'F');
        cx += w;
      }
      this.font(7.5, 'bold');
      this.text(fmtTokens(tokensOf(s.impl)), x + labelW + barW + 2, ry + 4);
    });
    // legend
    let lx = x + labelW;
    const ly = this.y + 12 + sums.length * 9 + 2;
    for (const p of TOKEN_PARTS) {
      this.color(p.color, 'fill');
      this.doc.rect(lx, ly, 3, 3, 'F');
      this.font(7.5, 'normal', MUTED);
      const label = `${p.label} ${shareText(sums, p.key)}`;
      this.text(label, lx + 4.2, ly + 2.6);
      lx += 4.2 + this.doc.getTextWidth(clean(label)) + 6;
    }
    this.y += h;
  }

  /** Grouped bars per feature: implementation tokens of each arm. */
  featureChart(unitLabel: string) {
    const { exp } = this;
    const feats = exp.features.filter((f) => exp.arms.some((a) => exp.tasks[f.implTasks[a] || '']));
    if (!feats.length) return;
    const groupH = exp.arms.length * 5 + 5;
    this.ensure(14 + Math.min(feats.length, 4) * groupH);
    this.font(9, 'bold');
    this.text(`Implementation tokens per feature`, M, this.y + 3.5);
    this.font(7.5, 'normal', MUTED);
    this.text(`Hidden-test score after each bar. ${unitLabel}`, M, this.y + 8);
    this.y += 12;
    const top = Math.max(1, ...feats.flatMap((f) => exp.arms.map((a) => { const t = exp.tasks[f.implTasks[a] || '']; return t ? tokensOf(t.totals) : 0; })));
    const labelW = 30;
    const valueW = 34;
    const barW = CW - labelW - valueW;
    for (const f of feats) {
      this.ensure(groupH);
      this.font(8, 'bold');
      this.text(f.id, M, this.y + 3.5);
      exp.arms.forEach((a, i) => {
        const t = exp.tasks[f.implTasks[a] || ''];
        const v = t ? tokensOf(t.totals) : 0;
        const ry = this.y + i * 5;
        this.color(ARM_COLOR[a], 'fill');
        if (v > 0) this.doc.rect(M + labelW, ry, Math.max(0.6, (v / top) * barW), 3.6, 'F');
        const r = f.results[a];
        this.font(7, 'normal', MUTED);
        this.text(`${t ? fmtTokens(v) : '-'}${r?.status === 'done' ? ` · ${fmtPct(r.score ?? 0)}` : ''}`, M + labelW + barW + 2, ry + 2.9);
      });
      this.y += groupH;
    }
    this.y += 2;
  }
}

function shareText(sums: ArmSummary[], key: 'input' | 'output' | 'cacheWrite' | 'cacheRead') {
  const all = sums.reduce((n, s) => n + tokensOf(s.impl), 0);
  const part = sums.reduce((n, s) => n + s.impl[key], 0);
  if (!all) return '';
  const pct = (part / all) * 100;
  return `(${pct < 1 && pct > 0 ? '<1' : pct.toFixed(0)}%)`;
}

export async function downloadPdf(exp: Experiment, unit: CostUnit) {
  const R = new Report(exp);
  const { doc } = R;
  const sums = exp.arms.map((a) => armSummary(exp, a));
  const rep = headToHeadReport(exp, unit);
  const cLabel = costLabel(unit);

  // ---------- page 1: summary and head to head ----------
  R.header();
  R.font(11, 'bold');
  R.text('At a glance', M, R.y + 3);
  R.y += 7;
  R.armTiles(sums, unit);

  const warnings = evalWarnings(exp);
  if (rep?.staleSetup) R.callout('Rosetta was re-initialized after Rosetta + Graphify copied its setup, so the two arms no longer start from the same Rosetta setup.');
  if (warnings.length) R.callout(`These accuracy scores do not measure the implementations, because the hidden tests' environment broke. Re-run the evaluation to get real scores. ${warnings.join('; ')}.`);

  if (rep) {
    R.heading('Rosetta + Graphify vs Rosetta', 'Difference = Rosetta + Graphify minus Rosetta. Green is better, red is worse.');
    const body: string[][] = [];
    const tones: Record<number, 'good' | 'bad' | ''> = {};
    const sections = new Set<number>();
    for (const row of rep.rows) {
      if ('section' in row) { sections.add(body.length); body.push([row.section, '', '', '']); continue; }
      tones[body.length] = row.d[1];
      body.push([row.label, row.r, row.b, row.d[0]]);
    }
    autoTable(doc, {
      startY: R.y,
      margin: { left: M, right: M },
      head: [['Metric', ARM_LABEL.rosetta, ARM_LABEL.both, 'Difference']],
      body: body.map((r) => r.map(clean)),
      theme: 'plain',
      styles: { font: 'helvetica', fontSize: 8.5, cellPadding: { top: 1.6, bottom: 1.6, left: 2.5, right: 2.5 }, textColor: INK, lineColor: LINE },
      headStyles: { fontStyle: 'bold', fillColor: INK, textColor: [255, 255, 255] },
      columnStyles: { 0: { cellWidth: 62 }, 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
      didParseCell: (d) => {
        if (d.section === 'head' && d.column.index > 0) d.cell.styles.halign = 'right';
        if (d.section !== 'body') return;
        if (sections.has(d.row.index)) {
          d.cell.styles.fillColor = PANEL;
          d.cell.styles.fontStyle = 'bold';
          d.cell.styles.textColor = MUTED;
          d.cell.styles.fontSize = 7.5;
          if (d.column.index === 0) d.cell.colSpan = 4;
        } else if (d.column.index === 3 && tones[d.row.index]) {
          d.cell.styles.textColor = tones[d.row.index] === 'good' ? GOOD : BAD;
          d.cell.styles.fontStyle = 'bold';
        }
        if (d.column.index > 0 && d.column.index < 3) d.cell.styles.textColor = INK;
      },
      didDrawCell: (d) => {
        if (d.section === 'body' && !sections.has(d.row.index) && d.column.index === 0) {
          R.color(LINE, 'draw');
          doc.setLineWidth(0.15);
          doc.line(M, d.cell.y + d.cell.height, M + CW, d.cell.y + d.cell.height);
        }
      },
    });
    R.y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 3;
    for (const n of rep.notes) {
      R.ensure(10);
      R.y += R.para(`•  ${n.text}`, M, R.y, CW, 8, n.warn ? WARN_INK : MUTED) + 1.2;
    }
  }

  // ---------- charts ----------
  R.doc.addPage();
  R.y = M;
  R.heading('Charts', 'Initialization makes the repository tool-ready; implementation covers every feature (latest attempt per arm).');
  const colW = (CW - 8) / 2;
  const chartRows = (pick: (s: ArmSummary) => number, fmt: (n: number) => string) => sums.map((s) => ({ arm: s.arm, value: pick(s), display: fmt(pick(s)) }));
  const charts: { title: string; rows: { arm: ArmKey; value: number; display: string }[]; max?: number }[] = [
    { title: 'Initialization tokens', rows: chartRows((s) => tokensOf(s.init), fmtTokens) },
    { title: 'Implementation tokens', rows: chartRows((s) => tokensOf(s.impl), fmtTokens) },
    { title: 'Accuracy (weighted hidden-test score)', rows: sums.map((s) => ({ arm: s.arm, value: s.accuracy ?? 0, display: s.accuracy === null ? 'n/a' : fmtPct(s.accuracy) })), max: 1 },
    unit === 'none'
      ? { title: 'Total tokens (init + implementation)', rows: chartRows((s) => tokensOf(addTotals(s.init, s.impl)), fmtTokens) }
      : { title: `Total ${cLabel.toLowerCase()} (init + implementation)`, rows: chartRows((s) => costValue(addTotals(s.init, s.impl), unit), (n) => fmtCostNumber(n, unit)) },
  ];
  for (let i = 0; i < charts.length; i += 2) {
    const hA = R.barChart(M, R.y, colW, charts[i].title, charts[i].rows, charts[i].max);
    const hB = charts[i + 1] ? R.barChart(M + colW + 8, R.y, colW, charts[i + 1].title, charts[i + 1].rows, charts[i + 1].max) : 0;
    R.y += Math.max(hA, hB) + 5;
  }
  R.tokenMix(sums);
  R.y += 4;
  R.featureChart(unit === 'none' ? '' : `${cLabel} per feature is in the tables that follow.`);

  // ---------- full tables ----------
  R.heading('Arm comparison', 'All arms, all features. Green marks the best value in each row.');
  const rows = resultRows(exp, unit, sums);
  const tBody: string[][] = [];
  const bestCol: Record<number, number> = {};
  const secRows = new Set<number>();
  for (const r of rows) {
    if (r.section) { secRows.add(tBody.length); tBody.push([r.section, ...exp.arms.map(() => '')]); continue; }
    bestCol[tBody.length] = bestIdx(r.vals!, r.better ?? null);
    tBody.push([r.label!.startsWith('·') ? `     ${r.label!.replace(/^· /, '')}` : r.label!, ...r.vals!.map((v) => (v === null ? '-' : r.fmt!(v)))]);
  }
  autoTable(doc, {
    startY: R.y,
    margin: { left: M, right: M },
    head: [['Metric', ...exp.arms.map((a) => ARM_LABEL[a])]],
    body: tBody.map((r) => r.map(clean)),
    theme: 'plain',
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: { top: 1.5, bottom: 1.5, left: 2.5, right: 2.5 }, textColor: INK },
    headStyles: { fontStyle: 'bold', fillColor: INK, textColor: [255, 255, 255] },
    columnStyles: Object.fromEntries(exp.arms.map((_, i) => [i + 1, { halign: 'right' as const }])),
    didParseCell: (d) => {
      if (d.section === 'head' && d.column.index > 0) d.cell.styles.halign = 'right';
      if (d.section !== 'body') return;
      if (secRows.has(d.row.index)) {
        d.cell.styles.fillColor = PANEL; d.cell.styles.fontStyle = 'bold'; d.cell.styles.textColor = MUTED; d.cell.styles.fontSize = 7.5;
        if (d.column.index === 0) d.cell.colSpan = exp.arms.length + 1;
      } else if (d.column.index > 0 && bestCol[d.row.index] === d.column.index - 1) {
        d.cell.styles.textColor = GOOD; d.cell.styles.fontStyle = 'bold';
      } else if (d.column.index === 0 && String(d.cell.raw).startsWith(' ')) {
        d.cell.styles.textColor = MUTED;
      }
    },
  });
  R.y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 3;
  const overhead = harnessOverhead(exp);
  R.ensure(12);
  R.y += R.para(`Writing specs and tests is harness overhead shared by all arms: ${fmtTokens(tokensOf(overhead))} tokens · ${fmtCost(overhead, unit)}. Token totals include fresh input, output, cache writes and cache reads, from the agent's per-model usage report, which includes subagents.`, M, R.y, CW, 8, MUTED) + 2;

  if (exp.features.length) {
    R.heading('Per feature', 'Implementation tokens, cost and hidden-test score for each arm.');
    autoTable(doc, {
      startY: R.y,
      margin: { left: M, right: M },
      head: [['Feature', ...exp.arms.map((a) => ARM_LABEL[a])]],
      body: exp.features.map((f) => [
        `${f.id}  ${f.request.length > 60 ? `${f.request.slice(0, 60)}...` : f.request}`,
        ...exp.arms.map((a) => {
          const t = exp.tasks[f.implTasks[a] || ''];
          const r = f.results[a];
          if (!t) return '-';
          const parts = [fmtTokens(tokensOf(t.totals))];
          if (unit !== 'none') parts.push(fmtCost(t.totals, unit));
          parts.push(r?.status === 'done' ? `${fmtPct(r.score ?? 0)} (${r.passed}/${r.total})` : 'not evaluated');
          return parts.join('\n');
        }),
      ].map(clean)),
      theme: 'striped',
      styles: { font: 'helvetica', fontSize: 8, cellPadding: 2, textColor: INK },
      headStyles: { fontStyle: 'bold', fillColor: INK, textColor: [255, 255, 255] },
      alternateRowStyles: { fillColor: PANEL },
      columnStyles: Object.fromEntries(exp.arms.map((_, i) => [i + 1, { halign: 'right' as const, cellWidth: 30 }])),
      didParseCell: (d) => { if (d.section === 'head' && d.column.index > 0) d.cell.styles.halign = 'right'; },
    });
    R.y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 3;
  }

  R.ensure(10);
  R.y += R.para(`Generated by AgentBench from experiment ${exp.id} (created ${new Date(exp.createdAt).toLocaleDateString()}). Each feature runs once per arm, so small differences can be run-to-run noise. ${fmtInt(exp.features.length)} feature(s) in total.`, M, R.y, CW, 7.5, MUTED);

  R.footers();
  doc.setProperties({ title: `${exp.name} - AgentBench results`, subject: 'AgentBench experiment report', creator: 'AgentBench' });
  doc.save(`${exportFileBase(exp)}.pdf`);
}
