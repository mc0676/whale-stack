import { computeDegreeBrightness, computeEdgeWidth, getKindMeta } from './constants.mjs';
import { buildClusterAggregates, queryVisibleIndices } from './spatial.mjs';

const MIN_SCALE = 0.12;
const MAX_SCALE = 18;
const MAX_LAYERED_EDGES = 2500;
const MAX_DETAIL_LABELS = 96;
const MAX_LANDMARKS_IN_CLUSTER = 140;

const MODE_LABELS = {
  cluster: '聚合视图',
  layered: '分层视图',
  detail: '明细视图',
};

// 确定性低透明背景星尘（零动画、零 Math.random）
const STARFIELD = Array.from({ length: 64 }, (_, i) => {
  const s1 = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  const s2 = Math.sin(i * 269.5 + 183.3) * 43758.5453;
  const s3 = Math.sin(i * 419.2 + 97.1) * 43758.5453;
  return {
    nx: s1 - Math.floor(s1),
    ny: s2 - Math.floor(s2),
    r: 0.6 + (s3 - Math.floor(s3)) * 1.1,
    a: 0.08 + ((i * 37) % 100) / 550,
  };
});

function requestFrame(cb) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return { kind: 'raf', id: globalThis.requestAnimationFrame(cb) };
  }
  return { kind: 'timeout', id: setTimeout(cb, 0) };
}

function cancelFrame(token) {
  if (!token) return;
  if (token.kind === 'raf' && typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(token.id);
  } else {
    clearTimeout(token.id);
  }
}

function drawBackdrop(ctx, width, height) {
  const grad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.44,
    Math.min(width, height) * 0.06,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.8,
  );
  grad.addColorStop(0, '#122236');
  grad.addColorStop(0.48, '#0b1624');
  grad.addColorStop(1, '#060c15');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // 极淡背景星尘
  ctx.save();
  ctx.fillStyle = '#c8e4ff';
  for (let i = 0; i < STARFIELD.length; i += 1) {
    const st = STARFIELD[i];
    ctx.globalAlpha = st.a;
    ctx.beginPath();
    ctx.arc(st.nx * width, st.ny * height, st.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // 极淡同心星轨
  ctx.save();
  ctx.strokeStyle = 'rgba(124, 196, 255, 0.055)';
  ctx.lineWidth = 1;
  const cx = width * 0.5;
  const cy = height * 0.48;
  const step = Math.max(96, Math.min(width, height) * 0.24);
  for (let r = step; r <= Math.max(width, height) * 0.72; r += step) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawDiamond(ctx, cx, cy, r) {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r, cy);
  if (typeof ctx.closePath === 'function') {
    ctx.closePath();
  } else {
    ctx.lineTo(cx, cy - r);
  }
}

function getMetricBrightness(node, idx, scene) {
  const metric = scene.displayMetric === 'degree' ? 'degree' : 'hitsUsed';
  if (metric === 'degree') {
    const deg = scene.filtered.visibleDegree ? (scene.filtered.visibleDegree[idx] || 0) : (scene.graph.degree[idx] || 0);
    const maxDeg = scene.filtered.maxVisibleDegree ?? scene.graph.maxDegree ?? 0;
    return computeDegreeBrightness(deg, maxDeg);
  }
  return node.brightness;
}

function pickTopLandmarks(graph, indices, limit, scene) {
  if (indices.length <= limit) return indices;
  const scored = indices.slice().sort((a, b) => {
    const ba = getMetricBrightness(graph.nodes[a], a, scene).value;
    const bb = getMetricBrightness(graph.nodes[b], b, scene).value;
    if (bb !== ba) return bb - ba;
    return (graph.degree[b] || 0) - (graph.degree[a] || 0);
  });
  return scored.slice(0, limit);
}

function getNodeVisualColor(node) {
  if (node.category === 'daily_digest') return { color: '#7cc4ff', glow: 'rgba(124, 196, 255, 0.44)' };
  if (node.category === 'open_loop') return { color: '#ffb86b', glow: 'rgba(255, 184, 107, 0.42)' };
  if (node.category === 'person_hub') return { color: '#66dece', glow: 'rgba(102, 222, 206, 0.42)' };
  return getKindMeta(node.kind);
}

/**
 * Canvas 2D 按需绘制渲染器：
 * - 零常驻动画循环，所有变更通过 requestRender() 合并到单帧。
 * - 支持 hitsUsed（真实使用次数）与 degree（连接数量）双模式切换。
 * - 明确区分人物枢纽（双环虚线）、当日回顾（菱形星标）、未完事项（琥珀菱框）与长期记忆（圆星）。
 * - 实际用过节点呈现光晕与高亮白核，未用零值克制但清晰，未知值为空心暗环。
 * - 支持聚簇气泡点击下钻（pickClusterAtScreen）。
 * - 绝不计算或伪造帧率（FPS）。
 */
export function createGalaxyCanvasRenderer(canvas, { onStats } = {}) {
  const ctx = typeof canvas?.getContext === 'function' ? canvas.getContext('2d') : null;
  let width = 800;
  let height = 560;
  let dpr = 1;
  let destroyed = false;
  let frameToken = null;
  let scene = null;
  let lastClusters = [];
  let userMovedCamera = false;

  const transform = { tx: width / 2, ty: height / 2, scale: 1 };

  function setSize(nextWidth, nextHeight, nextDpr = 1) {
    const w = Math.max(120, Math.floor(nextWidth || 0));
    const h = Math.max(120, Math.floor(nextHeight || 0));
    const r = Math.min(2, Math.max(1, Number(nextDpr) || 1));
    if (w === width && h === height && r === dpr && canvas.width === Math.floor(w * r)) {
      return;
    }
    const prevCenterWorldX = (width * 0.5 - transform.tx) / transform.scale;
    const prevCenterWorldY = (height * 0.5 - transform.ty) / transform.scale;
    width = w;
    height = h;
    dpr = r;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    if (!userMovedCamera && scene?.layout?.bounds) {
      applyFitBounds(scene.layout.bounds);
    } else {
      transform.tx = width * 0.5 - prevCenterWorldX * transform.scale;
      transform.ty = height * 0.5 - prevCenterWorldY * transform.scale;
    }
    requestRender();
  }

  function worldToScreen(wx, wy) {
    return {
      x: wx * transform.scale + transform.tx,
      y: wy * transform.scale + transform.ty,
    };
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - transform.tx) / transform.scale,
      y: (sy - transform.ty) / transform.scale,
    };
  }

  function getWorldRect(marginPx = 40) {
    const minW = screenToWorld(-marginPx, -marginPx);
    const maxW = screenToWorld(width + marginPx, height + marginPx);
    return {
      minX: Math.min(minW.x, maxW.x),
      maxX: Math.max(minW.x, maxW.x),
      minY: Math.min(minW.y, maxW.y),
      maxY: Math.max(minW.y, maxW.y),
    };
  }

  function applyFitBounds(bounds) {
    if (!bounds) {
      transform.scale = 1;
      transform.tx = width * 0.5;
      transform.ty = height * 0.5;
      return;
    }
    const bw = Math.max(1, bounds.width);
    const bh = Math.max(1, bounds.height);
    const scaleX = (width * 0.88) / bw;
    const scaleY = (height * 0.86) / bh;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(scaleX, scaleY)));
    const cx = (bounds.minX + bounds.maxX) * 0.5;
    const cy = (bounds.minY + bounds.maxY) * 0.5;
    transform.scale = scale;
    transform.tx = width * 0.5 - cx * scale;
    transform.ty = height * 0.5 - cy * scale;
  }

  function fitBounds(bounds) {
    userMovedCamera = false;
    applyFitBounds(bounds);
    requestRender();
  }

  function fitIndices(indices, layout) {
    if (!indices || indices.length === 0 || !layout) return;
    userMovedCamera = true;
    if (indices.length === 1) {
      focusWorldPoint(layout.xs[indices[0]], layout.ys[indices[0]], 1.45);
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i];
      const px = layout.xs[idx];
      const py = layout.ys[idx];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const pad = Math.max(76, Math.max(maxX - minX, maxY - minY) * 0.24);
    applyFitBounds({
      minX: minX - pad,
      maxX: maxX + pad,
      minY: minY - pad,
      maxY: maxY + pad,
      width: Math.max(140, maxX - minX + pad * 2),
      height: Math.max(140, maxY - minY + pad * 2),
    });
    requestRender();
  }

  function panBy(dx, dy) {
    userMovedCamera = true;
    transform.tx += dx;
    transform.ty += dy;
    requestRender();
  }

  function zoomAt(factor, anchorX = width * 0.5, anchorY = height * 0.5) {
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, transform.scale * factor));
    if (nextScale === transform.scale) return;
    userMovedCamera = true;
    const wx = (anchorX - transform.tx) / transform.scale;
    const wy = (anchorY - transform.ty) / transform.scale;
    transform.scale = nextScale;
    transform.tx = anchorX - wx * nextScale;
    transform.ty = anchorY - wy * nextScale;
    requestRender();
  }

  function focusWorldPoint(wx, wy, minScale = 1.35) {
    userMovedCamera = true;
    const nextScale = Math.min(MAX_SCALE, Math.max(transform.scale, minScale));
    transform.scale = nextScale;
    transform.tx = width * 0.5 - wx * nextScale;
    transform.ty = height * 0.5 - wy * nextScale;
    requestRender();
  }

  function pickClusterAtScreen(sx, sy) {
    for (let i = 0; i < lastClusters.length; i += 1) {
      const c = lastClusters[i];
      const r = Math.min(34, 7 + Math.sqrt(c.count) * 2.15) + 4;
      if (Math.hypot(sx - c.screenX, sy - c.screenY) <= r) {
        return c;
      }
    }
    return null;
  }

  function setScene(nextScene) {
    scene = nextScene;
    requestRender();
  }

  function resolveMode(visibleCount, lodMode) {
    if (lodMode === 'cluster') return 'cluster';
    if (lodMode === 'points') return visibleCount > 1200 ? 'layered' : 'detail';
    if (visibleCount > 800 && transform.scale < 0.82) return 'cluster';
    if (visibleCount > 550 && transform.scale < 1.6) return 'layered';
    return 'detail';
  }

  function drawEdge(edge, xs, ys, opts) {
    const x1 = xs[edge.fromIndex] * transform.scale + transform.tx;
    const y1 = ys[edge.fromIndex] * transform.scale + transform.ty;
    const x2 = xs[edge.toIndex] * transform.scale + transform.tx;
    const y2 = ys[edge.toIndex] * transform.scale + transform.ty;
    if (
      (x1 < -60 && x2 < -60)
      || (x1 > width + 60 && x2 > width + 60)
      || (y1 < -60 && y2 < -60)
      || (y1 > height + 60 && y2 > height + 60)
    ) {
      return null;
    }

    const lineWidth = computeEdgeWidth(edge.strength) * (opts.highlighted ? 1.55 : (opts.isSmallGraph ? 1.2 : 0.85));
    ctx.lineWidth = Math.max(opts.highlighted ? 1.8 : (opts.isSmallGraph ? 1.0 : 0.55), Math.min(5.2, lineWidth));
    if (edge.strength === null) {
      ctx.setLineDash(opts.highlighted ? [6, 3] : [4, 4]);
    } else {
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = opts.color;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    return { mx: (x1 + x2) * 0.5, my: (y1 + y2) * 0.5 };
  }

  function drawNode(node, brightness, sx, sy, radius, alpha, isSelected, isNeighbor, isHovered, isSmallGraph, displayMetric) {
    const meta = getNodeVisualColor(node);
    const knownBrightness = brightness.known;
    const isActuallyUsed = displayMetric !== 'degree' && node.usageState === 'used';
    const isBeacon = node.category === 'daily_digest' || node.category === 'open_loop';

    ctx.save();
    ctx.globalAlpha = alpha;

    // 光晕：选中、悬停、实际用过、高亮枢纽或小图信标
    if (
      isSelected
      || isHovered
      || isActuallyUsed
      || isBeacon
      || (knownBrightness && (brightness.value >= 0.65 || (isSmallGraph && brightness.value >= 0.4)) && alpha > 0.45)
    ) {
      const glowMult = isSelected ? 4.2 : isHovered ? 3.2 : isActuallyUsed ? 3.3 : isBeacon ? 2.8 : 2.1;
      const glowRadius = radius * glowMult;
      const glowGrad = ctx.createRadialGradient(sx, sy, radius * 0.18, sx, sy, glowRadius);
      glowGrad.addColorStop(
        0,
        isSelected
          ? 'rgba(102, 222, 206, 0.72)'
          : isActuallyUsed
            ? 'rgba(255, 244, 196, 0.58)'
            : meta.glow,
      );
      glowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glowGrad;
      ctx.beginPath();
      ctx.arc(sx, sy, glowRadius, 0, Math.PI * 2);
      ctx.fill();
    }

    if (isBeacon) {
      // 当日回顾 / 未完事项：菱形信标
      const dr = radius + 2.2;
      drawDiamond(ctx, sx, sy, dr);
      ctx.fillStyle = isSelected ? '#ffffff' : meta.color;
      ctx.fill();
      ctx.strokeStyle = isSelected ? '#66dece' : 'rgba(255, 255, 255, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    } else if (knownBrightness) {
      ctx.fillStyle = isSelected ? '#ffffff' : meta.color;
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fill();

      // 实际用过节点叠加明亮白核，拉开与未用零值星点的视觉层级
      if (isActuallyUsed && !isSelected) {
        ctx.fillStyle = '#fff9e6';
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(1.8, radius * 0.44), 0, Math.PI * 2);
        ctx.fill();
      }

      if (isNeighbor && !isSelected) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(sx, sy, radius + 1.2, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else {
      // 指标值未知：暗色空心圆环，与合法零值（小实心星）严格区分
      ctx.fillStyle = '#0a1421';
      ctx.strokeStyle = isSelected ? '#ffffff' : meta.color;
      ctx.lineWidth = Math.max(1.6, radius * 0.34);
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // 匿名无日期人物枢纽：细虚线外环
    if ((node.isDatelessMember || node.category === 'person_hub') && !isSelected) {
      ctx.setLineDash([3, 2.5]);
      ctx.strokeStyle = isNeighbor ? '#66dece' : 'rgba(102, 222, 206, 0.72)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 3.6, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (isSelected) {
      ctx.strokeStyle = '#66dece';
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 6, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(102, 222, 206, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 11.5, 0, Math.PI * 2);
      ctx.stroke();
    } else if (isHovered) {
      ctx.strokeStyle = 'rgba(230, 244, 255, 0.9)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 4.2, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }

  function measureLabelWidth(text) {
    if (typeof ctx.measureText === 'function') {
      const m = ctx.measureText(text);
      if (m && Number.isFinite(m.width) && m.width > 0) return m.width;
    }
    return text.length * 10.5;
  }

  function drawLabels(items, allowAll = false) {
    if (items.length === 0) return;
    ctx.save();
    ctx.font = '12px system-ui, "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const placed = [];
    const cap = allowAll ? items.length : MAX_DETAIL_LABELS;

    for (let i = 0; i < items.length && placed.length < cap; i += 1) {
      const item = items[i];
      const rawText = item.text;
      const displayText = rawText.length > 14 ? `${rawText.slice(0, 13)}…` : rawText;
      const boxW = Math.min(188, measureLabelWidth(displayText) + 10);
      const boxH = 18;

      const candidates = [
        { lx: item.x + item.r + 6, ly: item.y },
        { lx: item.x - item.r - 6 - boxW, ly: item.y },
      ];

      let chosen = null;
      for (let c = 0; c < candidates.length; c += 1) {
        const cand = candidates[c];
        if (cand.lx < 2 || cand.lx + boxW > width - 2 || cand.ly - boxH * 0.5 < 2 || cand.ly + boxH * 0.5 > height - 2) {
          continue;
        }
        let overlaps = false;
        if (!item.priority && !allowAll) {
          for (let j = 0; j < placed.length; j += 1) {
            const p = placed[j];
            if (
              cand.lx < p.x + p.w + 2
              && cand.lx + boxW + 2 > p.x
              && cand.ly - boxH * 0.5 < p.y + p.h * 0.5 + 1
              && cand.ly + boxH * 0.5 + 1 > p.y - p.h * 0.5
            ) {
              overlaps = true;
              break;
            }
          }
        }
        if (!overlaps) {
          chosen = cand;
          break;
        }
      }

      if (!chosen) {
        if (!item.priority && !allowAll) continue;
        chosen = {
          lx: Math.max(4, Math.min(width - boxW - 4, item.x + item.r + 6)),
          ly: Math.max(12, Math.min(height - 12, item.y)),
        };
      }

      placed.push({ x: chosen.lx, y: chosen.ly, w: boxW, h: boxH });
      ctx.fillStyle = item.priority ? 'rgba(9, 17, 29, 0.94)' : 'rgba(9, 17, 29, 0.78)';
      ctx.fillRect(chosen.lx - 3, chosen.ly - 9, boxW, 18);
      if (item.priority) {
        ctx.strokeStyle = 'rgba(102, 222, 206, 0.55)';
        ctx.lineWidth = 1;
        if (typeof ctx.strokeRect === 'function') {
          ctx.strokeRect(chosen.lx - 3, chosen.ly - 9, boxW, 18);
        }
      }
      ctx.fillStyle = item.priority ? '#f4fcff' : 'rgba(226, 238, 250, 0.94)';
      ctx.fillText(displayText, chosen.lx + 2, chosen.ly);
    }
    ctx.restore();
  }

  function renderNow() {
    frameToken = null;
    if (destroyed || !ctx) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawBackdrop(ctx, width, height);

    if (!scene || !scene.graph || scene.graph.nodes.length === 0) {
      lastClusters = [];
      ctx.fillStyle = 'rgba(162, 184, 208, 0.9)';
      ctx.font = '14px system-ui, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('当前无可见记忆节点', width * 0.5, height * 0.5);
      ctx.restore();
      if (typeof onStats === 'function') {
        onStats({
          mode: 'detail',
          modeLabel: MODE_LABELS.detail,
          scale: transform.scale,
          visibleNodes: 0,
          inViewportNodes: 0,
          drawnEdges: 0,
          clusterCount: 0,
        });
      }
      return;
    }

    const { graph, layout, spatial, filtered, focus, hoveredId, lodMode, displayMetric } = scene;
    const { xs, ys } = layout;
    const visibleMask = filtered.visibleMask;
    const totalVisible = filtered.visibleIndices.length;
    const isSmallGraph = totalVisible <= 140;
    const isTinyGraph = totalVisible <= 12;

    if (totalVisible === 0) {
      lastClusters = [];
      ctx.fillStyle = 'rgba(162, 184, 208, 0.9)';
      ctx.font = '14px system-ui, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('没有符合筛选条件的记忆节点', width * 0.5, height * 0.5);
      ctx.restore();
      if (typeof onStats === 'function') {
        onStats({
          mode: 'detail',
          modeLabel: MODE_LABELS.detail,
          scale: transform.scale,
          visibleNodes: 0,
          inViewportNodes: 0,
          drawnEdges: 0,
          clusterCount: 0,
        });
      }
      return;
    }

    const mode = resolveMode(totalVisible, lodMode);
    const worldRect = getWorldRect(64);
    const inViewport = queryVisibleIndices(spatial, worldRect, visibleMask);
    const selectedIndex = focus ? focus.node.index : -1;
    const hoveredIndex = hoveredId != null ? (graph.nodeIndexById.get(hoveredId) ?? -1) : -1;
    const hasFocus = Boolean(focus);

    // 星域淡框与标题
    if (layout.sectors.length > 0 && transform.scale < 2.1) {
      ctx.save();
      ctx.font = '12px system-ui, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < layout.sectors.length; i += 1) {
        const sec = layout.sectors[i];
        const sc = worldToScreen(sec.x, sec.y);
        const sr = sec.radius * transform.scale;
        if (sc.x + sr < -40 || sc.x - sr > width + 40 || sc.y + sr < -40 || sc.y - sr > height + 40) {
          continue;
        }
        const isDaily = sec.scopeKey === '当天记忆';
        const isLoop = sec.scopeKey === '未完事项';
        ctx.strokeStyle = isDaily
          ? 'rgba(124, 196, 255, 0.24)'
          : isLoop
            ? 'rgba(255, 184, 107, 0.24)'
            : 'rgba(102, 222, 206, 0.11)';
        ctx.lineWidth = isDaily || isLoop ? 1.2 : 1;
        if (isDaily || isLoop) ctx.setLineDash([4, 4]);
        else ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, Math.max(18, sr), 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        if (sr > 24) {
          ctx.fillStyle = isDaily
            ? 'rgba(155, 210, 255, 0.85)'
            : isLoop
              ? 'rgba(255, 205, 145, 0.85)'
              : 'rgba(170, 196, 222, 0.68)';
          ctx.fillText(sec.label, sc.x, Math.max(14, sc.y - sr - 10));
        }
      }
      ctx.restore();
    }

    let drawnEdges = 0;
    let clusterCount = 0;
    const labelItems = [];

    // 1. 绘制背景边
    if (mode !== 'cluster') {
      const edgeIndices = filtered.visibleEdgeIndices;
      const limit = mode === 'layered' ? Math.min(edgeIndices.length, MAX_LAYERED_EDGES) : edgeIndices.length;
      const step = edgeIndices.length > limit ? Math.ceil(edgeIndices.length / limit) : 1;
      ctx.save();
      for (let i = 0; i < edgeIndices.length; i += step) {
        const eIdx = edgeIndices[i];
        if (hasFocus && focus.edgeIndexSet.has(eIdx)) continue;
        const edge = graph.edges[eIdx];
        const alpha = hasFocus
          ? 0.08
          : isSmallGraph
            ? (edge.strength === null ? 0.34 : 0.24 + edge.strength * 0.36)
            : (0.14 + (edge.strength ?? 0.25) * 0.26);
        const color = `rgba(130, 184, 255, ${alpha.toFixed(3)})`;
        if (drawEdge(edge, xs, ys, { color, highlighted: false, isSmallGraph })) {
          drawnEdges += 1;
        }
      }
      ctx.restore();
    }

    // 2. 选中聚焦的一跳关联边
    if (hasFocus) {
      const drawEdgeText = focus.edgeIndexSet.size <= 16;
      const selSx = xs[selectedIndex] * transform.scale + transform.tx;
      const selSy = ys[selectedIndex] * transform.scale + transform.ty;
      ctx.save();
      ctx.font = '10.5px system-ui, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const eIdx of focus.edgeIndexSet) {
        const edge = graph.edges[eIdx];
        const color = edge.strength === null
          ? 'rgba(102, 222, 206, 0.88)'
          : `rgba(102, 222, 206, ${(0.56 + edge.strength * 0.42).toFixed(3)})`;
        const mid = drawEdge(edge, xs, ys, { color, highlighted: true, isSmallGraph: true });
        if (mid) {
          drawnEdges += 1;
          if (drawEdgeText && edge.kind && Math.hypot(mid.mx - selSx, mid.my - selSy) > 64) {
            ctx.setLineDash([]);
            ctx.fillStyle = 'rgba(9, 17, 29, 0.9)';
            const w = edge.kind.length * 10.5 + 8;
            ctx.fillRect(mid.mx - w * 0.5, mid.my - 8, w, 16);
            ctx.fillStyle = '#a6f7ec';
            ctx.fillText(edge.kind, mid.mx, mid.my);
          }
        }
      }
      ctx.restore();
    }

    // 3. 绘制节点 / 聚簇
    if (mode === 'cluster') {
      const clusters = buildClusterAggregates(graph, layout, inViewport, transform, 54);
      lastClusters = clusters;
      clusterCount = clusters.length;
      for (let i = 0; i < clusters.length; i += 1) {
        const c = clusters[i];
        const meta = getKindMeta(c.dominantKind);
        const r = Math.min(34, 7 + Math.sqrt(c.count) * 2.15);
        ctx.save();
        ctx.globalAlpha = hasFocus ? 0.3 : 0.88;
        const grad = ctx.createRadialGradient(c.screenX, c.screenY, r * 0.15, c.screenX, c.screenY, r * 1.48);
        grad.addColorStop(0, meta.glow);
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(c.screenX, c.screenY, r * 1.48, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = meta.color;
        ctx.globalAlpha = hasFocus ? 0.22 : (0.3 + c.maxBrightness * 0.52);
        ctx.beginPath();
        ctx.arc(c.screenX, c.screenY, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = meta.color;
        ctx.globalAlpha = hasFocus ? 0.3 : 0.78;
        ctx.lineWidth = 1.2;
        ctx.stroke();

        if (c.count >= 2 && r >= 11) {
          ctx.globalAlpha = hasFocus ? 0.45 : 0.98;
          ctx.fillStyle = '#eff7ff';
          ctx.font = '600 11px ui-monospace, Consolas, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(c.count), c.screenX, c.screenY);
        }
        ctx.restore();
      }

      const landmarks = pickTopLandmarks(graph, inViewport, MAX_LANDMARKS_IN_CLUSTER, scene);
      for (let i = 0; i < landmarks.length; i += 1) {
        const idx = landmarks[i];
        if (idx === selectedIndex || (hasFocus && focus.neighborIndexSet.has(idx))) continue;
        const node = graph.nodes[idx];
        const b = getMetricBrightness(node, idx, scene);
        const sx = xs[idx] * transform.scale + transform.tx;
        const sy = ys[idx] * transform.scale + transform.ty;
        const r = 2.1 + b.value * 4;
        drawNode(node, b, sx, sy, r, hasFocus ? 0.25 : 0.94, false, false, idx === hoveredIndex, false, displayMetric);
      }
    } else {
      lastClusters = [];
      for (let i = 0; i < inViewport.length; i += 1) {
        const idx = inViewport[i];
        if (idx === selectedIndex || (hasFocus && focus.neighborIndexSet.has(idx))) continue;
        const node = graph.nodes[idx];
        const b = getMetricBrightness(node, idx, scene);
        const sx = xs[idx] * transform.scale + transform.tx;
        const sy = ys[idx] * transform.scale + transform.ty;
        const zoomFactor = Math.min(1.42, Math.max(0.84, Math.sqrt(transform.scale)));
        const isUsed = displayMetric !== 'degree' && node.usageState === 'used';
        const isBeacon = node.category === 'daily_digest' || node.category === 'open_loop';
        const radius = isSmallGraph
          ? (node.category === 'person_hub'
            ? 7.2
            : isBeacon
              ? 6.4
              : (4.0 + b.value * 4.8 + (isUsed ? 1.4 : 0))) * Math.min(1.28, Math.max(0.86, zoomFactor))
          : b.known
            ? (1.9 + b.value * 4.8) * zoomFactor
            : 3.2 * Math.min(1.3, Math.max(0.82, Math.sqrt(transform.scale)));
        const alpha = hasFocus
          ? (isSmallGraph ? 0.24 : 0.16)
          : isSmallGraph
            ? (b.known ? (isUsed ? 1 : (0.72 + b.value * 0.28)) : (node.category === 'person_hub' ? 0.92 : 0.78))
            : b.known
              ? (0.3 + b.value * 0.7)
              : 0.58;
        drawNode(node, b, sx, sy, radius, alpha, false, false, idx === hoveredIndex, isSmallGraph, displayMetric);

        const shouldLabel = !hasFocus && mode === 'detail' && (
          isTinyGraph
          || node.category === 'person_hub'
          || isBeacon
          || isUsed
          || (totalVisible <= 90 && transform.scale >= 0.45)
          || (transform.scale >= 0.9 && b.value >= 0.54)
        );
        if (shouldLabel) {
          labelItems.push({
            x: sx,
            y: sy,
            r: radius,
            text: node.label ?? node.id,
            priority: idx === hoveredIndex || node.category === 'person_hub' || isBeacon,
          });
        }
      }
    }

    // 4. 始终在最顶层绘制聚焦一跳邻居与选中节点
    if (hasFocus) {
      for (const nIdx of focus.neighborIndexSet) {
        const node = graph.nodes[nIdx];
        const b = getMetricBrightness(node, nIdx, scene);
        const sx = xs[nIdx] * transform.scale + transform.tx;
        const sy = ys[nIdx] * transform.scale + transform.ty;
        const radius = isSmallGraph
          ? (node.category === 'person_hub' ? 7.8 : 5.6 + b.value * 3.8)
          : Math.max(3.8, (2.4 + b.value * 4.8) * Math.min(1.4, Math.max(0.85, Math.sqrt(transform.scale))));
        drawNode(node, b, sx, sy, radius, 1, false, true, nIdx === hoveredIndex, isSmallGraph, displayMetric);
        labelItems.push({
          x: sx,
          y: sy,
          r: radius,
          text: node.label ?? node.id,
          priority: false,
        });
      }

      const sel = focus.node;
      const selB = getMetricBrightness(sel, sel.index, scene);
      const sx = xs[sel.index] * transform.scale + transform.tx;
      const sy = ys[sel.index] * transform.scale + transform.ty;
      const radius = Math.max(6.8, (isSmallGraph ? 7.2 : 4) + selB.value * (isSmallGraph ? 3.4 : 5));
      drawNode(sel, selB, sx, sy, radius, 1, true, false, false, isSmallGraph, displayMetric);
      labelItems.unshift({
        x: sx,
        y: sy,
        r: radius + 4,
        text: sel.label ?? sel.id,
        priority: true,
      });
    } else if (hoveredIndex >= 0 && visibleMask[hoveredIndex] === 1) {
      const hov = graph.nodes[hoveredIndex];
      const sx = xs[hoveredIndex] * transform.scale + transform.tx;
      const sy = ys[hoveredIndex] * transform.scale + transform.ty;
      labelItems.unshift({
        x: sx,
        y: sy,
        r: 8,
        text: hov.label ?? hov.id,
        priority: true,
      });
    }

    drawLabels(labelItems, isTinyGraph && !hasFocus);
    ctx.restore();

    if (typeof onStats === 'function') {
      onStats({
        mode,
        modeLabel: MODE_LABELS[mode] || MODE_LABELS.detail,
        scale: transform.scale,
        visibleNodes: totalVisible,
        inViewportNodes: inViewport.length,
        drawnEdges,
        clusterCount,
      });
    }
  }

  function requestRender() {
    if (destroyed || frameToken !== null) return;
    frameToken = requestFrame(renderNow);
  }

  function destroy() {
    destroyed = true;
    cancelFrame(frameToken);
    frameToken = null;
    scene = null;
    lastClusters = [];
  }

  return {
    setSize,
    setScene,
    fitBounds,
    fitIndices,
    panBy,
    zoomAt,
    focusWorldPoint,
    pickClusterAtScreen,
    worldToScreen,
    screenToWorld,
    getTransform: () => ({ ...transform }),
    getSize: () => ({ width, height, dpr }),
    requestRender,
    renderNow,
    destroy,
  };
}
