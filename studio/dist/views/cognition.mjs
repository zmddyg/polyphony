import { cognitionReport } from '../core/cognition.mjs';
import { renderRichMathHtml } from '../core/math-render.mjs';

export function renderCognitionReport(state) {
  if (Number(state.round) !== 2 || !['reveal', 'closed'].includes(state.phase)) return '';
  const r = cognitionReport(state);
  const pct = (n, d) => d ? Math.round(n * 100 / d) : 0;
  return `<section class="cognition-report" aria-label="两轮认知跃迁战报">
    <header><h2>两轮认知跃迁战报</h2><span>灰条：第 1 轮 · 绿条：第 2 轮改答</span></header>
    <div class="cognition-kpis"><div><span>参与人数</span><strong>${r.second.total}</strong><small>第 2 轮提交 · 第 1 轮 ${r.first.total}${state.simulatedResponseCount || state.responses?.some(x => x.simulated) ? ' · 含模拟' : ''}</small></div>
      <div><span>改答比例</span><strong>${r.revisionPercent == null ? '—' : r.revisionPercent + '%'}</strong><small>${r.paired.total ? `${r.paired.changed} / ${r.paired.total} 位同学调整了选项` : '需同班两轮配对统计'}</small></div>
      <div><span>正确率变化</span><strong>${r.firstCorrect == null || r.secondCorrect == null ? '开放讨论' : `${r.firstCorrect}% → ${r.secondCorrect}%`}</strong><small>${r.correct ? '按本页参考答案统计' : '本题无唯一标准答案'}</small></div></div>
    <ol class="cognition-bars">${state.lesson.options.map((o, i) => {
      const a = pct(r.first.counts[o.id] ?? 0, r.first.total), b = pct(r.second.counts[o.id] ?? 0, r.second.total), delta = b - a;
      return `<li><div class="cognition-option"><b>${String.fromCharCode(65 + i)}</b><span>${renderRichMathHtml(o.label)}</span><em>${delta > 0 ? '+' : delta < 0 ? '−' : ''}${Math.abs(delta)}<small>%</small></em></div><div class="cognition-tracks"><div><i style="width:${a}%"></i><span>第 1 轮 ${a}%</span></div><div><i style="width:${b}%"></i><span>第 2 轮 ${b}%</span></div></div></li>`;
    }).join('')}</ol>
    <aside class="cognition-summary"><strong>教学小结</strong><span>选项变化之外，更要关注学生是否能说清背后的依据。${r.revisionPercent == null ? '' : `本轮共 ${r.paired.changed} / ${r.paired.total} 位同学调整了判断。`}</span></aside>
  </section>`;
}

export function renderContrastWall(state) {
  if (!['reveal', 'branch'].includes(state.phase) || Number(state.round) !== 1 || !(state.analysis?.contrastPair?.length >= 2)) return '';
  const pair = [...state.analysis.contrastPair.slice(0, 2)].sort((a, b) => (a.tone === 'alert' ? 0 : 1) - (b.tone === 'alert' ? 0 : 1));
  return `<section class="contrast-wall" aria-label="核心观点对照"><header><h2>核心思路对照</h2><p>${renderRichMathHtml(state.analysis.headline)}</p></header><div class="contrast-pair">${pair.map((p, i) => `<article class="contrast-quote ${i ? 'is-insight' : 'is-alert'}"><span>${renderRichMathHtml(p.sideLabel)}</span><blockquote>“${renderRichMathHtml(p.quote)}”</blockquote><small>匿名学生理由</small></article>`).join('')}</div></section>`;
}
