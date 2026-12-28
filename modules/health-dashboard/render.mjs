import {
  formatBeijingDateTime,
  formatBeijingShort,
  formatDurationMs,
  formatMicroCny,
  formatRatio,
  formatInt,
} from './time.mjs';
import {
  TURN_CATEGORIES,
  TURN_CATEGORY_MAP,
} from './analytics.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PAGE_SIZE = 50;

const TONE_HEX = {
  teal: '#66dece',
  blue: '#82b8ff',
  purple: '#b79eff',
  muted: '#6f829a',
  gold: '#f6ba66',
  coral: '#ff8e72',
};

const SERVICE_STATE_META = {
  ok: { label: '正常', tone: 'teal' },
  degraded: { label: '降级', tone: 'gold' },
  down: { label: '异常', tone: 'coral' },
  unknown: { label: '未知', tone: 'muted' },
};

const TOOL_STATE_META = {
  success: { label: '成功', tone: 'teal' },
  failed: { label: '失败', tone: 'coral' },
  cancelled: { label: '已取消', tone: 'muted' },
  unfinished: { label: '未结束', tone: 'gold' },
  unknown: { label: '未知', tone: 'muted' },
};

function appendChild(doc, parent, child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    for (const c of child) appendChild(doc, parent, c);
    return;
  }
  if (typeof child === 'object' && typeof child.nodeType === 'number') {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(doc.createTextNode(String(child)));
}

function el(doc, tag, attrs, children) {
  const node = doc.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'text') {
        node.textContent = String(v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  appendChild(doc, node, children);
  return node;
}

function svgEl(doc, tag, attrs, children) {
  const node = doc.createElementNS(SVG_NS, tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      node.setAttribute(k, String(v));
    }
  }
  appendChild(doc, node, children);
  return node;
}

function kpiCard(doc, label, value, tone = '', note = '') {
  const valClass = tone ? `whd-kpi-val whd-tone-${tone}` : 'whd-kpi-val';
  return el(doc, 'div', { class: 'whd-kpi' }, [
    el(doc, 'div', { class: 'whd-kpi-label', text: label }),
    el(doc, 'div', { class: valClass, text: value }),
    note ? el(doc, 'div', { class: 'whd-kpi-note', text: note }) : null,
  ]);
}

function badge(doc, text, tone = 'muted') {
  return el(doc, 'span', { class: `whd-badge whd-badge-${tone}`, text });
}

function card(doc, title, subText, bodyChildren) {
  return el(doc, 'section', { class: 'whd-card' }, [
    el(doc, 'div', { class: 'whd-card-head' }, [
      el(doc, 'h3', { class: 'whd-card-title', text: title }),
      subText ? el(doc, 'span', { class: 'whd-card-sub', text: subText }) : null,
    ]),
    bodyChildren,
  ]);
}

function pager(doc, prefix, page, totalItems, pageSize = PAGE_SIZE) {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(totalPages, Math.max(1, page));
  const start = totalItems === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const end = Math.min(totalItems, safePage * pageSize);

  return el(doc, 'div', { class: 'whd-pager' }, [
    el(doc, 'span', { text: `显示 ${start}–${end} / 共 ${totalItems} 条` }),
    totalPages > 1
      ? el(doc, 'div', { class: 'whd-pager-btns' }, [
          el(doc, 'button', {
            type: 'button',
            class: 'whd-btn',
            'data-whd-page-target': prefix,
            'data-whd-page-val': String(safePage - 1),
            disabled: safePage <= 1,
            text: '上一页',
          }),
          el(doc, 'span', { text: `第 ${safePage} / ${totalPages} 页` }),
          el(doc, 'button', {
            type: 'button',
            class: 'whd-btn',
            'data-whd-page-target': prefix,
            'data-whd-page-val': String(safePage + 1),
            disabled: safePage >= totalPages,
            text: '下一页',
          }),
        ])
      : null,
  ]);
}

function formatGroupCost(group) {
  if (group.knownMicroCny === null) return '未知';
  const base = formatMicroCny(group.knownMicroCny);
  if (group.hasPartialPricing) return `${base}*`;
  return base;
}

function formatCostNote(group) {
  if (group.requestCount === 0) return '无请求';
  if (group.pricedCount === 0) return `缺计价 ${group.unpricedCount} 条（不估算）`;
  if (group.hasPartialPricing) {
    return `含 ${group.unpricedCount} 条缺计价（未计入）`;
  }
  if (group.zeroPricedCount > 0 && group.knownMicroCny === 0) {
    return '已知零费用';
  }
  return `已计价 ${group.pricedCount} 条`;
}

function makeSelect(doc, filterKey, label, options, currentValue) {
  return el(doc, 'select', {
    class: 'whd-select',
    'data-whd-filter': filterKey,
    'aria-label': label,
  }, options.map((opt) => el(doc, 'option', {
    value: opt.value,
    selected: opt.value === currentValue,
    text: opt.label,
  })));
}

function buildCoverageSection(doc, cov) {
  if (!cov.coverageKnown) {
    return card(
      doc,
      '数据覆盖与缺口',
      '覆盖范围未知',
      el(doc, 'div', {
        class: 'whd-banner',
        text: '快照未提供 coverage 区间数组，无法判定统计窗口内是否存在采集缺口。',
      }),
    );
  }

  if (!cov.windowValid) {
    return card(
      doc,
      '数据覆盖与缺口',
      cov.windowInverted ? '时间窗异常' : '时间窗未知',
      el(doc, 'div', {
        class: 'whd-banner whd-banner-error',
        text: cov.windowInverted
          ? '统计窗口终点小于或等于起点 (to <= from)，无法计算覆盖率与缺口。'
          : '统计窗口缺少有效起止时间戳 (from / to)，无法计算覆盖率与缺口。',
      }),
    );
  }

  const ratioLabel = formatRatio(cov.coverageRatio);
  const svgWidth = 800;
  const barHeight = 28;
  const rects = cov.timeline.map((seg) => {
    const x = (seg.startPct / 100) * svgWidth;
    const w = Math.max(1.5, (seg.widthPct / 100) * svgWidth);
    const fill = seg.kind === 'covered' ? '#49b8aa' : '#c95c48';
    const label = seg.kind === 'covered'
      ? `有记录 ${formatBeijingShort(seg.from)} ~ ${formatBeijingShort(seg.to)} (${formatDurationMs(seg.durationMs)})`
      : `数据缺口 ${formatBeijingShort(seg.from)} ~ ${formatBeijingShort(seg.to)} (${formatDurationMs(seg.durationMs)})`;
    return svgEl(doc, 'rect', {
      x: x.toFixed(2),
      y: '2',
      width: w.toFixed(2),
      height: String(barHeight),
      rx: '2',
      fill,
      opacity: seg.kind === 'covered' ? '0.9' : '0.82',
    }, svgEl(doc, 'title', null, label));
  });

  const timelineSvg = svgEl(doc, 'svg', {
    class: 'whd-svg',
    viewBox: `0 0 ${svgWidth} 52`,
    role: 'img',
    'aria-label': `数据覆盖率 ${ratioLabel}，缺口 ${cov.gaps.length} 段`,
  }, [
    svgEl(doc, 'rect', {
      x: '0', y: '2', width: String(svgWidth), height: String(barHeight),
      rx: '4', fill: '#1b2635', stroke: '#33455d', 'stroke-width': '1',
    }),
    rects,
    svgEl(doc, 'text', { x: '2', y: '46', fill: '#96a7bd', 'font-size': '11' }, formatBeijingDateTime(cov.windowFrom)),
    svgEl(doc, 'text', { x: String(svgWidth - 2), y: '46', fill: '#96a7bd', 'font-size': '11', 'text-anchor': 'end' }, formatBeijingDateTime(cov.windowTo)),
  ]);

  const gapListNode = cov.gaps.length > 0
    ? el(doc, 'div', { class: 'whd-gap-list' }, cov.gaps.slice(0, 12).map((g) =>
        el(doc, 'div', { class: 'whd-gap-item' }, [
          el(doc, 'span', { text: `缺口：${formatBeijingDateTime(g.from)} → ${formatBeijingDateTime(g.to)}` }),
          el(doc, 'span', { class: 'whd-mono', text: formatDurationMs(g.durationMs) }),
        ]),
      ))
    : el(doc, 'div', {
        class: 'whd-banner whd-banner-info',
        text: '当前统计窗口内覆盖完整，无采集缺口。',
      });

  const invalidNote = cov.invalidIntervals.length > 0
    ? el(doc, 'div', {
        class: 'whd-banner whd-banner-error',
        text: `检测到 ${cov.invalidIntervals.length} 条无效或负覆盖区间，已剔除不参与覆盖率计算。`,
      })
    : null;

  return card(
    doc,
    '数据覆盖与缺口',
    `覆盖率 ${ratioLabel} · 有记录 ${formatDurationMs(cov.coveredMs)} · 缺口 ${cov.gaps.length} 段 (${formatDurationMs(cov.gapMs)})`,
    [
      el(doc, 'div', { class: 'whd-svg-box' }, timelineSvg),
      el(doc, 'div', { class: 'whd-legend' }, [
        el(doc, 'span', { class: 'whd-legend-item' }, [
          el(doc, 'span', { class: 'whd-dot', style: 'background:#49b8aa' }),
          '有记录区间',
        ]),
        el(doc, 'span', { class: 'whd-legend-item' }, [
          el(doc, 'span', { class: 'whd-dot', style: 'background:#c95c48' }),
          '无记录缺口',
        ]),
      ]),
      gapListNode,
      cov.gaps.length > 12
        ? el(doc, 'div', { class: 'whd-card-sub', text: `其余 ${cov.gaps.length - 12} 段缺口未展开` })
        : null,
      invalidNote,
    ],
  );
}

function buildServicesSection(doc, services) {
  if (!services.provided) {
    return card(doc, '服务状态', '未提供', el(doc, 'div', { class: 'whd-empty', text: '快照未提供 services 状态清单（未知）。' }));
  }
  if (services.items.length === 0) {
    return card(doc, '服务状态', '0 项', el(doc, 'div', { class: 'whd-empty', text: '暂无服务健康检查记录。' }));
  }
  const summary = `正常 ${services.counts.ok} · 降级 ${services.counts.degraded} · 异常 ${services.counts.down} · 未知 ${services.counts.unknown}`;
  return card(
    doc,
    '服务状态',
    summary,
    el(doc, 'div', { class: 'whd-service-grid' }, services.items.map((svc) => {
      const meta = SERVICE_STATE_META[svc.stateKind] ?? SERVICE_STATE_META.unknown;
      const badgeLabel = svc.stateKind === 'unknown' && svc.rawState
        ? `未知 (${svc.rawState})`
        : meta.label;
      return el(doc, 'div', { class: 'whd-service-item' }, [
        el(doc, 'div', { class: 'whd-service-top' }, [
          el(doc, 'span', { class: 'whd-service-name', text: svc.name }),
          badge(doc, badgeLabel, meta.tone),
        ]),
        el(doc, 'div', {
          class: 'whd-card-sub',
          text: `检查时间：${formatBeijingDateTime(svc.checkedAt)}`,
        }),
      ]);
    })),
  );
}

function buildCategoryBar(doc, health) {
  const total = health.totalTurns ?? 0;
  if (total <= 0) {
    return el(doc, 'div', { class: 'whd-empty', text: '暂无回合数据可绘制分布。' });
  }
  const svgW = 800;
  let x = 0;
  const segs = [];
  for (const cat of TURN_CATEGORIES) {
    const count = health.counts[cat.key] || 0;
    if (count <= 0) continue;
    const w = (count / total) * svgW;
    segs.push(svgEl(doc, 'rect', {
      x: x.toFixed(2),
      y: '2',
      width: Math.max(1.5, w).toFixed(2),
      height: '22',
      fill: TONE_HEX[cat.tone] ?? TONE_HEX.muted,
    }, svgEl(doc, 'title', null, `${cat.label}: ${count} (${((count / total) * 100).toFixed(1)}%)`)));
    x += w;
  }

  return [
    el(doc, 'div', { class: 'whd-svg-box' }, svgEl(doc, 'svg', {
      class: 'whd-svg',
      viewBox: `0 0 ${svgW} 26`,
      role: 'img',
      'aria-label': '回合分类分布条',
    }, segs)),
    el(doc, 'div', { class: 'whd-legend' }, TURN_CATEGORIES.map((cat) => {
      const count = health.counts[cat.key] || 0;
      const suffix = cat.isFault ? '（故障）' : (cat.key === 'active_silence' || cat.key === 'timeout_silence' ? '（非故障）' : '');
      return el(doc, 'span', { class: 'whd-legend-item' }, [
        el(doc, 'span', { class: 'whd-dot', style: `background:${TONE_HEX[cat.tone]}` }),
        `${cat.label}${suffix}：${count}`,
      ]);
    })),
  ];
}

function buildHealthPanel(doc, data, state) {
  const { coverage, services, health, tools } = data;
  const kpis = el(doc, 'div', { class: 'whd-kpi-grid' }, [
    kpiCard(
      doc,
      '总回合数',
      health.provided ? formatInt(health.totalTurns) : '未知',
      '',
      health.provided ? `已测延迟 ${health.latency.validCount} 轮` : '未提供 turns',
    ),
    kpiCard(
      doc,
      '异常未回复（故障）',
      health.provided ? formatInt(health.faultCount) : '未知',
      health.faultCount > 0 ? 'coral' : 'teal',
      health.provided
        ? `故障率 ${formatRatio(health.faultRate)}（静默不计入故障）`
        : '未知',
    ),
    kpiCard(
      doc,
      '缺关联待核',
      health.provided ? formatInt(health.counts.pending_audit) : '未知',
      health.counts.pending_audit > 0 ? 'gold' : '',
      '单列待核，不归为故障或正常',
    ),
    kpiCard(
      doc,
      '超 60 秒 / 超 120 秒',
      health.provided ? `${health.over60sCount} / ${health.over120sCount}` : '未知',
      health.over120sCount > 0 ? 'coral' : (health.over60sCount > 0 ? 'gold' : ''),
      health.openOver60sCount > 0
        ? `含未结束超60s：${health.openOver60sCount}（单列）`
        : `60–120s：${health.between60And120sCount} 轮`,
    ),
    kpiCard(
      doc,
      '未结束',
      health.provided ? formatInt(health.counts.unfinished) : '未知',
      health.counts.unfinished > 0 ? 'gold' : '',
      `缺 endedAt：${health.missingEndedAtCount}`,
    ),
    kpiCard(
      doc,
      '主动沉默（非故障）',
      health.provided ? formatInt(health.counts.active_silence) : '未知',
      'blue',
      '策略静默，不计入故障',
    ),
    kpiCard(
      doc,
      '超时静默（非故障）',
      health.provided ? formatInt(health.counts.timeout_silence) : '未知',
      'purple',
      '单列静默，不计入故障',
    ),
    kpiCard(
      doc,
      '已取消（非故障）',
      health.provided ? formatInt(health.counts.cancelled) : '未知',
      'muted',
      '含接替/中止',
    ),
  ]);

  const filterButtons = [
    { key: 'all', label: `全部 (${health.turns.length})` },
    ...TURN_CATEGORIES.map((c) => ({ key: c.key, label: `${c.label} (${health.counts[c.key] || 0})` })),
    { key: 'over60s', label: `超 60s (${health.over60sCount})` },
    { key: 'over120s', label: `超 120s (${health.over120sCount})` },
    { key: 'negative', label: `负时长异常 (${health.negativeDurationCount})` },
  ];

  const filteredTurns = health.turns.filter((t) => {
    if (state.healthChannel !== 'all' && t.channel !== state.healthChannel) return false;
    if (state.healthCategory === 'all') return true;
    if (state.healthCategory === 'over60s') return t.over60s || t.openOver60s;
    if (state.healthCategory === 'over120s') return t.over120s || t.openOver120s;
    if (state.healthCategory === 'negative') return t.negativeDuration;
    return t.category === state.healthCategory;
  });

  const totalPages = Math.max(1, Math.ceil(filteredTurns.length / PAGE_SIZE));
  const safePage = Math.min(totalPages, Math.max(1, state.healthPage));
  const pageItems = filteredTurns.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const turnsTable = pageItems.length === 0
    ? el(doc, 'div', { class: 'whd-empty', text: health.provided ? '当前筛选条件下无回合记录。' : '快照未提供 turns 数据（未知）。' })
    : el(doc, 'div', { class: 'whd-table-wrap' }, el(doc, 'table', { class: 'whd-table' }, [
        el(doc, 'thead', null, el(doc, 'tr', null, [
          el(doc, 'th', { text: '回合 ID' }),
          el(doc, 'th', { text: '渠道' }),
          el(doc, 'th', { text: '开始时间 (UTC+8)' }),
          el(doc, 'th', { text: '分类' }),
          el(doc, 'th', { text: '原始状态' }),
          el(doc, 'th', { class: 'whd-num', text: '耗时' }),
          el(doc, 'th', { class: 'whd-num', text: '回复数' }),
          el(doc, 'th', { class: 'whd-num', text: '请求数' }),
          el(doc, 'th', { text: '标记 / 说明' }),
        ])),
        el(doc, 'tbody', null, pageItems.map((t) => {
          const catMeta = TURN_CATEGORY_MAP[t.category] ?? { label: '未知', tone: 'muted' };
          let durationText = '未知';
          if (t.negativeDuration) durationText = '异常（负时长）';
          else if (t.durationMs !== null) durationText = formatDurationMs(t.durationMs);
          else if (t.openElapsedMs !== null) durationText = `进行中 ${formatDurationMs(t.openElapsedMs)}`;
          else if (t.missingEndedAt) durationText = '未结束（缺 endedAt）';

          const flags = [];
          if (t.over120s) flags.push(badge(doc, '超 120s', 'coral'));
          else if (t.over60s) flags.push(badge(doc, '超 60s', 'gold'));
          else if (t.openOver120s) flags.push(badge(doc, '持续超 120s', 'coral'));
          else if (t.openOver60s) flags.push(badge(doc, '持续超 60s', 'gold'));
          if (t.negativeDuration) flags.push(badge(doc, '负时长', 'coral'));
          if (t.auditReason) flags.push(el(doc, 'span', { class: 'whd-card-sub', text: t.auditReason }));
          for (const note of t.notes) {
            flags.push(el(doc, 'span', { class: 'whd-card-sub', text: note }));
          }

          return el(doc, 'tr', null, [
            el(doc, 'td', { class: 'whd-mono' }, [t.id?.startsWith('turn_')
              ? el(doc,'button',{type:'button',class:'whd-pill-btn','data-turn-timeline':t.id,text:t.id.slice(0,13)+' · 时间线'})
              : el(doc,'span',{text:t.displayId})]),
            el(doc, 'td', { text: t.channel }),
            el(doc, 'td', { class: 'whd-mono', text: formatBeijingShort(t.at) }),
            el(doc, 'td', null, badge(doc, catMeta.label, catMeta.tone)),
            el(doc, 'td', { text: t.rawStatus ?? '未知' }),
            el(doc, 'td', { class: 'whd-num whd-mono', text: durationText }),
            el(doc, 'td', { class: 'whd-num', text: t.replyCount === null ? '未知' : String(t.replyCount) }),
            el(doc, 'td', { class: 'whd-num', text: String(t.requestCount) }),
            el(doc, 'td', null, flags.length ? el(doc, 'div', { class: 'whd-turn-chips' }, flags) : '—'),
          ]);
        })),
      ]));

  const auditItems = [];
  for (const t of health.pendingAuditTurns) {
    auditItems.push(el(doc, 'div', { class: 'whd-audit-row' }, [
      badge(doc, '回合待核', 'gold'),
      el(doc, 'span', { class: 'whd-mono', text: t.displayId }),
      el(doc, 'span', { text: t.channel }),
      el(doc, 'span', { class: 'whd-card-sub', text: t.auditReason ?? '缺少关联信息' }),
    ]));
  }
  if (tools.provided) {
    for (const c of tools.orphanCalls) {
      auditItems.push(el(doc, 'div', { class: 'whd-audit-row' }, [
        badge(doc, '工具缺关联', 'gold'),
        el(doc, 'span', { class: 'whd-mono', text: `${c.name} (${c.displayId})` }),
        el(doc, 'span', { class: 'whd-card-sub', text: `turnId: ${c.displayTurnId} 未在 turns 中找到` }),
      ]));
    }
  }
  for (const t of health.turns) {
    if (t.negativeDuration && t.category !== 'pending_audit') {
      auditItems.push(el(doc, 'div', { class: 'whd-audit-row' }, [
        badge(doc, '负时长', 'coral'),
        el(doc, 'span', { class: 'whd-mono', text: t.displayId }),
        el(doc, 'span', { class: 'whd-card-sub', text: t.notes.join('；') }),
      ]));
    }
  }

  return el(doc, 'div', { class: 'whd-panel', role: 'tabpanel', 'aria-label': '运行健康' }, [
    buildCoverageSection(doc, coverage),
    buildServicesSection(doc, services),
    kpis,
    card(
      doc,
      '回合状态分布',
      health.provided ? `P50 ${formatDurationMs(health.latency.p50Ms)} · P95 ${formatDurationMs(health.latency.p95Ms)}` : '未知',
      buildCategoryBar(doc, health),
    ),
    card(
      doc,
      '回合明细',
      `筛选后 ${filteredTurns.length} 轮`,
      [
        el(doc, 'div', { class: 'whd-controls' }, [
          ...filterButtons.map((b) => el(doc, 'button', {
            type: 'button',
            class: `whd-pill-btn${state.healthCategory === b.key ? ' whd-active' : ''}`,
            'data-whd-health-cat': b.key,
            text: b.label,
          })),
          makeSelect(
            doc,
            'healthChannel',
            '按渠道筛选回合',
            [
              { value: 'all', label: '全部渠道' },
              ...health.channels.map((ch) => ({ value: ch, label: ch })),
            ],
            state.healthChannel,
          ),
        ]),
        turnsTable,
        pager(doc, 'health', safePage, filteredTurns.length),
      ],
    ),
    card(
      doc,
      '待核与缺关联清单',
      `${auditItems.length} 项`,
      auditItems.length > 0
        ? el(doc, 'div', { class: 'whd-audit-list' }, auditItems.slice(0, 40))
        : el(doc, 'div', { class: 'whd-empty', text: '无待核或孤立关联项。' }),
    ),
  ]);
}

function buildDailyCostSvg(doc, byDay) {
  const days = byDay.filter((d) => d.key !== '未知日期').slice().reverse();
  if (days.length === 0) {
    return el(doc, 'div', { class: 'whd-empty', text: '暂无可绘制的北京时间自然日趋势。' });
  }
  const svgW = 800;
  const svgH = 190;
  const padL = 62;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const maxCost = Math.max(0, ...days.map((d) => d.knownMicroCny ?? 0));
  const safeMax = maxCost > 0 ? maxCost : 1;
  const slotW = plotW / days.length;
  const barW = Math.min(48, Math.max(12, slotW * 0.56));

  const gridLines = [0, 0.5, 1].map((f) => {
    const y = padT + plotH * (1 - f);
    const label = maxCost > 0 ? formatMicroCny(safeMax * f) : (f === 0 ? '¥0.0000' : '');
    return [
      svgEl(doc, 'line', {
        x1: String(padL), y1: y.toFixed(1), x2: String(svgW - padR), y2: y.toFixed(1),
        stroke: '#253142', 'stroke-width': '1',
      }),
      label ? svgEl(doc, 'text', {
        x: String(padL - 8), y: (y + 4).toFixed(1),
        fill: '#96a7bd', 'font-size': '10.5', 'text-anchor': 'end',
      }, label) : null,
    ];
  });

  const bars = days.map((d, idx) => {
    const cx = padL + idx * slotW + slotW / 2;
    const x = cx - barW / 2;
    const isUnknown = d.knownMicroCny === null;
    const h = isUnknown ? 6 : (d.knownMicroCny / safeMax) * plotH;
    const y = padT + plotH - h;
    const tip = `${d.key} | 请求 ${d.requestCount} | 已知费用 ${formatGroupCost(d)} | 缓存比例 ${formatRatio(d.cacheRatio)}`;
    return [
      svgEl(doc, 'rect', {
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: Math.max(isUnknown ? 6 : 2, h).toFixed(1),
        rx: '3',
        fill: isUnknown ? '#556579' : (d.hasPartialPricing ? '#f6ba66' : '#66dece'),
        opacity: isUnknown ? '0.65' : '0.92',
      }, svgEl(doc, 'title', null, tip)),
      svgEl(doc, 'text', {
        x: cx.toFixed(1),
        y: String(svgH - 12),
        fill: '#96a7bd',
        'font-size': '10.5',
        'text-anchor': 'middle',
      }, d.key.slice(5)),
    ];
  });

  return [
    el(doc, 'div', { class: 'whd-svg-box' }, svgEl(doc, 'svg', {
      class: 'whd-svg',
      viewBox: `0 0 ${svgW} ${svgH}`,
      role: 'img',
      'aria-label': '按北京时间自然日的已知费用趋势图',
    }, [gridLines, bars])),
    el(doc, 'div', { class: 'whd-legend' }, [
      el(doc, 'span', { class: 'whd-legend-item' }, [el(doc, 'span', { class: 'whd-dot', style: 'background:#66dece' }), '完整计价']),
      el(doc, 'span', { class: 'whd-legend-item' }, [el(doc, 'span', { class: 'whd-dot', style: 'background:#f6ba66' }), '部分缺计价(*)']),
      el(doc, 'span', { class: 'whd-legend-item' }, [el(doc, 'span', { class: 'whd-dot', style: 'background:#556579' }), '费用未知']),
    ]),
  ];
}

function buildCostGroupTable(doc, groups, keyHeader) {
  if (groups.length === 0) {
    return el(doc, 'div', { class: 'whd-empty', text: '当前筛选下无请求记录。' });
  }
  return el(doc, 'div', { class: 'whd-table-wrap' }, el(doc, 'table', { class: 'whd-table' }, [
    el(doc, 'thead', null, el(doc, 'tr', null, [
      el(doc, 'th', { text: keyHeader }),
      el(doc, 'th', { class: 'whd-num', text: '去重请求' }),
      el(doc, 'th', { class: 'whd-num', text: '输入(含缓存)' }),
      el(doc, 'th', { class: 'whd-num', text: '其中缓存' }),
      el(doc, 'th', { class: 'whd-num', text: '缓存比例' }),
      el(doc, 'th', { class: 'whd-num', text: '输出' }),
      el(doc, 'th', { class: 'whd-num', text: '已知费用' }),
      el(doc, 'th', { class: 'whd-num', text: '缺计价' }),
    ])),
    el(doc, 'tbody', null, groups.map((g) => el(doc, 'tr', null, [
      el(doc, 'td', { class: 'whd-mono', text: g.key }),
      el(doc, 'td', { class: 'whd-num', text: formatInt(g.requestCount) }),
      el(doc, 'td', { class: 'whd-num', text: formatInt(g.inputTokens) }),
      el(doc, 'td', { class: 'whd-num', text: formatInt(g.cachedTokens) }),
      el(doc, 'td', { class: 'whd-num', text: formatRatio(g.cacheRatio) }),
      el(doc, 'td', { class: 'whd-num', text: formatInt(g.outputTokens) }),
      el(doc, 'td', {
        class: `whd-num whd-mono${g.knownMicroCny === null ? ' whd-tone-muted' : (g.hasPartialPricing ? ' whd-tone-gold' : ' whd-tone-teal')}`,
        text: formatGroupCost(g),
      }),
      el(doc, 'td', {
        class: `whd-num${g.unpricedCount > 0 ? ' whd-tone-gold' : ' whd-tone-muted'}`,
        text: String(g.unpricedCount),
      }),
    ]))),
  ]));
}

function summarizeRequestsBy(requests, keyFn) {
  const map = new Map();
  for (const r of requests) {
    const k = keyFn(r);
    let bucket = map.get(k);
    if (!bucket) {
      bucket = [];
      map.set(k, bucket);
    }
    bucket.push(r);
  }
  return Array.from(map.entries()).map(([key, items]) => {
    let inputSum = 0; let inputKnownCount = 0;
    let cachedSum = 0; let cacheKnownCount = 0;
    let cacheRatioCachedSum = 0; let cacheRatioInputBase = 0;
    let outputSum = 0; let outputKnownCount = 0;
    let microCnySum = 0; let pricedCount = 0; let zeroPricedCount = 0; let unpricedCount = 0;

    for (const r of items) {
      if (r.input !== null) { inputSum += r.input; inputKnownCount += 1; }
      if (r.output !== null) { outputSum += r.output; outputKnownCount += 1; }
      if (!r.cachedExceedsInput && r.cached !== null) {
        cachedSum += r.cached;
        cacheKnownCount += 1;
        if (r.input !== null && r.input > 0) {
          cacheRatioCachedSum += r.cached;
          cacheRatioInputBase += r.input;
        }
      }
      if (r.microCny !== null) {
        microCnySum += r.microCny;
        pricedCount += 1;
        if (r.microCny === 0) zeroPricedCount += 1;
      } else {
        unpricedCount += 1;
      }
    }
    return {
      key,
      requestCount: items.length,
      inputTokens: inputKnownCount > 0 ? inputSum : null,
      cachedTokens: cacheKnownCount > 0 ? cachedSum : null,
      cacheRatio: cacheRatioInputBase > 0 ? cacheRatioCachedSum / cacheRatioInputBase : null,
      outputTokens: outputKnownCount > 0 ? outputSum : null,
      knownMicroCny: pricedCount > 0 ? microCnySum : null,
      pricedCount,
      zeroPricedCount,
      unpricedCount,
      hasPartialPricing: pricedCount > 0 && unpricedCount > 0,
    };
  });
}

function buildCostPanel(doc, data, state) {
  const { cost } = data;
  const filtered = cost.requests.filter((r) => {
    if (state.costDay !== 'all' && r.beijingDay !== state.costDay) return false;
    if (state.costChannel !== 'all' && r.channel !== state.costChannel) return false;
    if (state.costModel !== 'all' && r.model !== state.costModel) return false;
    return true;
  });

  const filteredSummary = summarizeRequestsBy(filtered, () => 'all')[0] ?? {
    key: 'all',
    requestCount: 0,
    inputTokens: null,
    cachedTokens: null,
    cacheRatio: null,
    outputTokens: null,
    knownMicroCny: null,
    pricedCount: 0,
    zeroPricedCount: 0,
    unpricedCount: 0,
    hasPartialPricing: false,
  };

  const byDay = summarizeRequestsBy(filtered, (r) => r.beijingDay).sort((a, b) => {
    if (a.key === '未知日期') return 1;
    if (b.key === '未知日期') return -1;
    return b.key.localeCompare(a.key);
  });

  const byCostSort = (a, b) => {
    const ca = a.knownMicroCny ?? -1;
    const cb = b.knownMicroCny ?? -1;
    if (cb !== ca) return cb - ca;
    if (b.requestCount !== a.requestCount) return b.requestCount - a.requestCount;
    return a.key.localeCompare(b.key);
  };
  const byChannel = summarizeRequestsBy(filtered, (r) => r.channel).sort(byCostSort);
  const byModel = summarizeRequestsBy(filtered, (r) => r.model).sort(byCostSort);

  const notes = [];
  if (cost.anomalies.duplicateRequestCount > 0) {
    notes.push(`已按请求 ID 去重 ${cost.anomalies.duplicateRequestCount} 条重复记录`);
  }
  if (cost.anomalies.cachedExceedsInputCount > 0) {
    notes.push(`检测到 ${cost.anomalies.cachedExceedsInputCount} 条 cached > input 异常（未计入缓存比例）`);
  }
  if (cost.anomalies.missingRequestIdCount > 0) {
    notes.push(`有 ${cost.anomalies.missingRequestIdCount} 条请求缺少 ID（无法去重）`);
  }
  if (cost.anomalies.negativeDurationCount > 0) {
    notes.push(`有 ${cost.anomalies.negativeDurationCount} 条请求存在负时长`);
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(totalPages, Math.max(1, state.costPage));
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return el(doc, 'div', { class: 'whd-panel', role: 'tabpanel', 'aria-label': '费用统计' }, [
    el(doc, 'div', { class: 'whd-banner whd-banner-info', text: '口径说明：input 已包含 cached，统计绝不将二者相加；microCny 为百万分之一元，null 表示未知（不估算），0 表示已知零费用；日期按北京时间（UTC+8）自然日切分。' }),
    notes.length > 0 ? el(doc, 'div', { class: 'whd-banner', text: notes.join('；') }) : null,
    el(doc, 'div', { class: 'whd-controls' }, [
      makeSelect(
        doc,
        'costDay',
        '按北京时间日期筛选',
        [{ value: 'all', label: '全部日期 (UTC+8)' }, ...cost.days.map((d) => ({ value: d, label: d }))],
        state.costDay,
      ),
      makeSelect(
        doc,
        'costChannel',
        '按渠道筛选费用',
        [{ value: 'all', label: '全部渠道' }, ...cost.channels.map((ch) => ({ value: ch, label: ch }))],
        state.costChannel,
      ),
      makeSelect(
        doc,
        'costModel',
        '按模型筛选费用',
        [{ value: 'all', label: '全部模型' }, ...cost.models.map((m) => ({ value: m, label: m }))],
        state.costModel,
      ),
    ]),
    el(doc, 'div', { class: 'whd-kpi-grid' }, [
      kpiCard(doc, '已知总费用', formatGroupCost(filteredSummary), filteredSummary.knownMicroCny === null ? 'muted' : (filteredSummary.hasPartialPricing ? 'gold' : 'teal'), formatCostNote(filteredSummary)),
      kpiCard(doc, '去重请求数', formatInt(filteredSummary.requestCount), '', cost.anomalies.duplicateRequestCount > 0 ? `剔除重复 ${cost.anomalies.duplicateRequestCount} 条` : '无重复 ID'),
      kpiCard(doc, '输入 Token（含缓存）', formatInt(filteredSummary.inputTokens), '', '不与 cached 相加'),
      kpiCard(doc, '缓存命中比例', formatRatio(filteredSummary.cacheRatio), 'blue', filteredSummary.cachedTokens !== null ? `缓存 ${formatInt(filteredSummary.cachedTokens)}` : '缓存数据未知'),
      kpiCard(doc, '输出 Token', formatInt(filteredSummary.outputTokens), '', '已知输出累计'),
      kpiCard(doc, '缺计价条数', formatInt(filteredSummary.unpricedCount), filteredSummary.unpricedCount > 0 ? 'gold' : '', '不估算金额'),
    ]),
    card(doc, '按北京时间自然日趋势', 'UTC+8 每日已知费用', buildDailyCostSvg(doc, byDay)),
    card(doc, '按北京时间自然日分组', `${byDay.length} 天`, buildCostGroupTable(doc, byDay, '北京时间日期')),
    el(doc, 'div', { class: 'whd-split-grid' }, [
      card(doc, '按渠道分组', `${byChannel.length} 个渠道`, buildCostGroupTable(doc, byChannel, '渠道')),
      card(doc, '按模型分组', `${byModel.length} 个模型`, buildCostGroupTable(doc, byModel, '模型')),
    ]),
    card(
      doc,
      '去重请求明细',
      `${filtered.length} 条`,
      [
        el(doc, 'div', { class: 'whd-controls' }, [
          el(doc, 'button', {
            type: 'button',
            class: `whd-pill-btn${state.showRequests ? ' whd-active' : ''}`,
            'data-whd-toggle': 'showRequests',
            text: state.showRequests ? '收起请求明细' : `展开请求明细 (${filtered.length} 条)`,
          }),
        ]),
        state.showRequests
          ? [
              pageItems.length === 0
                ? el(doc, 'div', { class: 'whd-empty', text: '无请求明细。' })
                : el(doc, 'div', { class: 'whd-table-wrap' }, el(doc, 'table', { class: 'whd-table' }, [
                    el(doc, 'thead', null, el(doc, 'tr', null, [
                      el(doc, 'th', { text: '请求 ID' }),
                      el(doc, 'th', { text: '日期 (UTC+8)' }),
                      el(doc, 'th', { text: '渠道' }),
                      el(doc, 'th', { text: '模型' }),
                      el(doc, 'th', { text: '状态' }),
                      el(doc, 'th', { class: 'whd-num', text: '输入(含缓存)' }),
                      el(doc, 'th', { class: 'whd-num', text: '缓存' }),
                      el(doc, 'th', { class: 'whd-num', text: '输出' }),
                      el(doc, 'th', { class: 'whd-num', text: '费用' }),
                      el(doc, 'th', { class: 'whd-num', text: '耗时' }),
                    ])),
                    el(doc, 'tbody', null, pageItems.map((r) => el(doc, 'tr', null, [
                      el(doc, 'td', { class: 'whd-mono', text: r.displayId }),
                      el(doc, 'td', { class: 'whd-mono', text: r.beijingDay }),
                      el(doc, 'td', { text: r.channel }),
                      el(doc, 'td', { class: 'whd-mono', text: r.model }),
                      el(doc, 'td', { text: r.state }),
                      el(doc, 'td', { class: 'whd-num', text: formatInt(r.input) }),
                      el(doc, 'td', { class: 'whd-num', text: r.cachedExceedsInput ? `${formatInt(r.cached)} (异常)` : formatInt(r.cached) }),
                      el(doc, 'td', { class: 'whd-num', text: formatInt(r.output) }),
                      el(doc, 'td', { class: 'whd-num whd-mono', text: r.microCny === null ? '未知' : formatMicroCny(r.microCny) }),
                      el(doc, 'td', { class: 'whd-num whd-mono', text: r.negativeDuration ? '异常（负时长）' : formatDurationMs(r.durationMs) }),
                    ]))),
                  ])),
              pager(doc, 'cost', safePage, filtered.length),
            ]
          : null,
      ],
    ),
  ]);
}

function buildToolsPanel(doc, data, state) {
  const { tools } = data;
  if (!tools.provided) {
    return el(doc, 'div', { class: 'whd-panel', role: 'tabpanel', 'aria-label': '工具统计' }, [
      el(doc, 'div', {
        class: 'whd-banner whd-banner-info',
        text: '快照未提供 tools 调用明细，工具调用次数显示为未知。面板严禁从工具目录数量推断调用次数，也不展示参数原文。',
      }),
      el(doc, 'div', { class: 'whd-kpi-grid' }, [
        kpiCard(doc, '工具调用总数', '未知', 'muted', '缺 tools 明细'),
        kpiCard(doc, '失败数 / 失败率', '未知', 'muted'),
        kpiCard(doc, '重试数 / 重试率', '未知', 'muted'),
        kpiCard(doc, '整体 P50 / P95', '未知', 'muted'),
        kpiCard(doc, `慢调用 (≥${formatDurationMs(tools.slowThresholdMs)})`, '未知', 'muted'),
      ]),
    ]);
  }

  const t = tools.totals;
  const filterOptions = [
    { key: 'all', label: `全部 (${t.calls})` },
    { key: 'slow', label: `仅慢调用 (${t.slowCalls})` },
    { key: 'failed', label: `仅失败 (${t.failures})` },
    { key: 'retry', label: `仅重试 (${t.retries})` },
    { key: 'orphan', label: `缺关联回合 (${t.orphanCalls})` },
    { key: 'anomaly', label: `数据异常 (${t.negativeDurationCount + t.missingFinishedAtCount})` },
  ];

  const filteredCalls = tools.calls.filter((c) => {
    if (state.selectedTool !== 'all' && c.name !== state.selectedTool) return false;
    if (state.toolFilter === 'slow') return c.isSlow;
    if (state.toolFilter === 'failed') return c.stateKind === 'failed';
    if (state.toolFilter === 'retry') return c.isRetry;
    if (state.toolFilter === 'orphan') return c.missingTurnLink;
    if (state.toolFilter === 'anomaly') return c.negativeDuration || c.missingFinishedAt;
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filteredCalls.length / PAGE_SIZE));
  const safePage = Math.min(totalPages, Math.max(1, state.toolPage));
  const pageItems = filteredCalls.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return el(doc, 'div', { class: 'whd-panel', role: 'tabpanel', 'aria-label': '工具统计' }, [
    el(doc, 'div', {
      class: 'whd-banner whd-banner-info',
      text: '隐私保护：工具页仅读取并展示调用元数据（名称、状态、耗时、重试链、匿名回合 ID），不读取也不展示任何参数或返回值原文。',
    }),
    el(doc, 'div', { class: 'whd-kpi-grid' }, [
      kpiCard(doc, '工具调用总数', formatInt(t.calls), '', t.duplicateToolCount > 0 ? `已去重 ${t.duplicateToolCount} 条` : `涉及 ${tools.byTool.length} 种工具`),
      kpiCard(doc, '失败数 / 失败率', `${t.failures} / ${formatRatio(t.failureRate)}`, t.failures > 0 ? 'coral' : 'teal', `取消 ${t.cancelled} · 未结束 ${t.unfinished}`),
      kpiCard(doc, '重试数 / 重试率', `${t.retries} / ${formatRatio(t.retryRate)}`, t.retries > 0 ? 'gold' : '', '按 retryOf 判定'),
      kpiCard(doc, '整体 P50 / P95', `${formatDurationMs(t.p50Ms)} / ${formatDurationMs(t.p95Ms)}`, '', `最大 ${formatDurationMs(t.maxMs)}`),
      kpiCard(doc, `慢调用 (≥${formatDurationMs(tools.slowThresholdMs)})`, formatInt(t.slowCalls), t.slowCalls > 0 ? 'gold' : '', `孤立无回合 ${t.orphanCalls}`),
    ]),
    card(
      doc,
      '按工具汇总',
      '点击工具行可筛选下方明细',
      [
        el(doc, 'div', { class: 'whd-controls' }, [
          el(doc, 'span', { class: 'whd-card-sub', text: '慢调用阈值：' }),
          makeSelect(
            doc,
            'slowThresholdMs',
            '慢调用阈值',
            [
              { value: '3000', label: '3 秒' },
              { value: '5000', label: '5 秒' },
              { value: '10000', label: '10 秒' },
              { value: '30000', label: '30 秒' },
            ],
            String(state.slowThresholdMs),
          ),
          state.selectedTool !== 'all'
            ? el(doc, 'button', {
                type: 'button',
                class: 'whd-btn',
                'data-whd-select-tool': 'all',
                text: `清除筛选：${state.selectedTool}`,
              })
            : null,
        ]),
        tools.byTool.length === 0
          ? el(doc, 'div', { class: 'whd-empty', text: '暂无工具调用明细记录。' })
          : el(doc, 'div', { class: 'whd-table-wrap' }, el(doc, 'table', { class: 'whd-table' }, [
              el(doc, 'thead', null, el(doc, 'tr', null, [
                el(doc, 'th', { text: '工具名称' }),
                el(doc, 'th', { class: 'whd-num', text: '调用' }),
                el(doc, 'th', { class: 'whd-num', text: '失败' }),
                el(doc, 'th', { class: 'whd-num', text: '重试' }),
                el(doc, 'th', { class: 'whd-num', text: 'P50' }),
                el(doc, 'th', { class: 'whd-num', text: 'P95' }),
                el(doc, 'th', { class: 'whd-num', text: '慢调用' }),
                el(doc, 'th', { text: '所属回合 (匿名 ID)' }),
              ])),
              el(doc, 'tbody', null, tools.byTool.map((row) => {
                const selected = state.selectedTool === row.name;
                const chips = row.turnIds.slice(0, 6).map((tid) => el(doc, 'span', { class: 'whd-chip', text: tid }));
                if (row.turnIds.length > 6) {
                  chips.push(el(doc, 'span', { class: 'whd-card-sub', text: `+${row.turnIds.length - 6}` }));
                }
                if (row.orphanCalls > 0) {
                  chips.push(badge(doc, `缺关联 ${row.orphanCalls}`, 'gold'));
                }
                return el(doc, 'tr', {
                  class: `whd-row-clickable${selected ? ' whd-row-selected' : ''}`,
                  'data-whd-select-tool': selected ? 'all' : row.name,
                }, [
                  el(doc, 'td', { class: 'whd-mono', text: row.name }),
                  el(doc, 'td', { class: 'whd-num', text: formatInt(row.calls) }),
                  el(doc, 'td', { class: `whd-num${row.failures > 0 ? ' whd-tone-coral' : ''}`, text: String(row.failures) }),
                  el(doc, 'td', { class: `whd-num${row.retries > 0 ? ' whd-tone-gold' : ''}`, text: String(row.retries) }),
                  el(doc, 'td', { class: 'whd-num whd-mono', text: formatDurationMs(row.p50Ms) }),
                  el(doc, 'td', { class: 'whd-num whd-mono', text: formatDurationMs(row.p95Ms) }),
                  el(doc, 'td', { class: `whd-num${row.slowCalls > 0 ? ' whd-tone-gold' : ''}`, text: String(row.slowCalls) }),
                  el(doc, 'td', null, chips.length ? el(doc, 'div', { class: 'whd-turn-chips' }, chips) : '未知'),
                ]);
              })),
            ])),
      ],
    ),
    card(
      doc,
      '调用与慢调用明细',
      `${filteredCalls.length} 条 · 不含参数原文`,
      [
        el(doc, 'div', { class: 'whd-controls' }, filterOptions.map((opt) => el(doc, 'button', {
          type: 'button',
          class: `whd-pill-btn${state.toolFilter === opt.key ? ' whd-active' : ''}`,
          'data-whd-tool-filter': opt.key,
          text: opt.label,
        }))),
        pageItems.length === 0
          ? el(doc, 'div', { class: 'whd-empty', text: '当前筛选下无工具调用记录。' })
          : el(doc, 'div', { class: 'whd-table-wrap' }, el(doc, 'table', { class: 'whd-table' }, [
              el(doc, 'thead', null, el(doc, 'tr', null, [
                el(doc, 'th', { text: '调用 ID' }),
                el(doc, 'th', { text: '工具名称' }),
                el(doc, 'th', { text: '所属回合' }),
                el(doc, 'th', { text: '状态' }),
                el(doc, 'th', { text: '开始时间 (UTC+8)' }),
                el(doc, 'th', { class: 'whd-num', text: '耗时' }),
                el(doc, 'th', { text: '重试来源' }),
                el(doc, 'th', { text: '标记' }),
              ])),
              el(doc, 'tbody', null, pageItems.map((c) => {
                const stMeta = TOOL_STATE_META[c.stateKind] ?? TOOL_STATE_META.unknown;
                const tags = [];
                if (c.isSlow) tags.push(badge(doc, '慢调用', 'gold'));
                if (c.isRetry) tags.push(badge(doc, '重试', 'blue'));
                if (c.missingTurnLink) tags.push(badge(doc, '缺关联回合', 'gold'));
                if (c.negativeDuration) tags.push(badge(doc, '负时长', 'coral'));
                if (c.missingFinishedAt) tags.push(badge(doc, '缺结束', 'muted'));
                return el(doc, 'tr', null, [
                  el(doc, 'td', { class: 'whd-mono', text: c.displayId }),
                  el(doc, 'td', { class: 'whd-mono', text: c.name }),
                  el(doc, 'td', { class: 'whd-mono' }, [c.displayTurnId?.startsWith('turn_')&&!c.missingTurnLink
                    ? el(doc,'button',{type:'button',class:'whd-pill-btn','data-turn-timeline':c.displayTurnId,text:c.displayTurnId.slice(0,13)+' · 时间线'})
                    : el(doc,'span',{text:c.displayTurnId})]),
                  el(doc, 'td', null, badge(doc, c.stateKind === 'unknown' && c.rawState ? `未知 (${c.rawState})` : stMeta.label, stMeta.tone)),
                  el(doc, 'td', { class: 'whd-mono', text: formatBeijingShort(c.startedAt) }),
                  el(doc, 'td', { class: 'whd-num whd-mono', text: c.negativeDuration ? '异常（负时长）' : formatDurationMs(c.durationMs) }),
                  el(doc, 'td', { class: 'whd-mono', text: c.retryOf ?? '—' }),
                  el(doc, 'td', null, tags.length ? el(doc, 'div', { class: 'whd-turn-chips' }, tags) : '—'),
                ]);
              })),
            ])),
        pager(doc, 'tool', safePage, filteredCalls.length),
      ],
    ),
  ]);
}

export function renderDashboard(rootEl, doc, data, state) {
  while (rootEl.firstChild) {
    rootEl.removeChild(rootEl.firstChild);
  }

  const tabs = [
    { key: 'health', label: '运行健康' },
    { key: 'cost', label: '费用统计' },
    { key: 'tools', label: '工具统计' },
  ];

  const metaText = data.versionValid
    ? `统计窗口（北京时间 UTC+8）：${formatBeijingDateTime(data.from)} → ${formatBeijingDateTime(data.to)}`
    : `版本校验失败 · 期望 version=1，实际收到 ${data.receivedVersion === null ? '未知' : String(data.receivedVersion)}`;

  const header = el(doc, 'header', { class: 'whd-header' }, [
    el(doc, 'div', { class: 'whd-title-group' }, [
      el(doc, 'h2', { class: 'whd-title', text: '运行健康 · 费用 · 工具' }),
      el(doc, 'div', { class: 'whd-meta', text: metaText }),
    ]),
    el(doc, 'div', { class: 'whd-tabs', role: 'tablist', 'aria-label': '仪表盘页签' }, tabs.map((t) => el(doc, 'button', {
      type: 'button',
      role: 'tab',
      class: 'whd-tab',
      'aria-selected': state.activeTab === t.key ? 'true' : 'false',
      tabindex: state.activeTab === t.key ? '0' : '-1',
      'data-whd-tab': t.key,
      text: t.label,
    }))),
  ]);

  appendChild(doc, rootEl, header);

  if (!data.versionValid) {
    appendChild(doc, rootEl, el(doc, 'div', {
      class: 'whd-banner whd-banner-error',
      role: 'alert',
      text: `${data.versionError}。组件不会使用演示数据兜底。`,
    }));
    return;
  }

  if (state.activeTab === 'cost') {
    appendChild(doc, rootEl, buildCostPanel(doc, data, state));
  } else if (state.activeTab === 'tools') {
    appendChild(doc, rootEl, buildToolsPanel(doc, data, state));
  } else {
    appendChild(doc, rootEl, buildHealthPanel(doc, data, state));
  }
}
