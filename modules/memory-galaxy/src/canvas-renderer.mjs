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
    height * 0.45,
    Math.min(width, height) * 0.08,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.78,
  );
  grad.addColorStop(0, '#111e2d');
  grad.addColorStop(0.55, '#0b1420');
  grad.addColorStop(1, '#070c14');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.strokeStyle = 'rgba(130, 184, 255, 0.045)';
  ctx.lineWidth = 1;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const step = Math.max(90, Math.min(width, height) * 0.22);
  for (let r = step; r <= Math.max(width, height) * 0.75; r += step) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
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

/**
 * Canvas 2D 按需绘制渲染器：
 * - 零常驻动画循环，所有变更通过 requestRender() 合并到单帧。
 * - 支持 hitsUsed（真实使用次数）与 degree（连接数量）双模式切换。
 * - 针对 3–120 节点小图提升半径、透明度、匿名成员标识与默认标签可读性。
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
    transform.tx = width * 0.5 - prevCenterWorldX * transform.scale;
    transform.ty = height * 0.5 - prevCenterWorldY * transform.scale;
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

  function fitBounds(bounds) {
    if (!bounds) {
      transform.scale = 1;
      transform.tx = width * 0.5;
      transform.ty = height * 0.5;
      requestRender();
      return;
    }
    const bw = Math.max(1, bounds.width);
    const bh = Math.max(1, bounds.height);
    const scaleX = (width * 0.86) / bw;
    const scaleY = (height * 0.84) / bh;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(scaleX, scaleY)));
    const cx = (bounds.minX + bounds.maxX) * 0.5;
    const cy = (bounds.minY + bounds.maxY) * 0.5;
    transform.scale = scale;
    transform.tx = width * 0.5 - cx * scale;
    transform.ty = height * 0.5 - cy * scale;
    requestRender();
  }

  /**
   * 舒适框选指定节点下标集合（用于“聚焦一跳关系”）。
   */
  function fitIndices(indices, layout) {
    if (!indices || indices.length === 0 || !layout) return;
    if (indices.length === 1) {
      focusWorldPoint(layout.xs[indices[0]], layout.ys[indices[0]], 1.4);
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
    const pad = Math.max(68, Math.max(maxX - minX, maxY - minY) * 0.22);
    fitBounds({
      minX: minX - pad,
      maxX: maxX + pad,
      minY: minY - pad,
      maxY: maxY + pad,
      width: Math.max(120, maxX - minX + pad * 2),
      height: Math.max(120, maxY - minY + pad * 2),
    });
  }

  function panBy(dx, dy) {
    transform.tx += dx;
    transform.ty += dy;
    requestRender();
  }

  function zoomAt(factor, anchorX = width * 0.5, anchorY = height * 0.5) {
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, transform.scale * factor));
    if (nextScale === transform.scale) return;
    const wx = (anchorX - transform.tx) / transform.scale;
    const wy = (anchorY - transform.ty) / transform.scale;
    transform.scale = nextScale;
    transform.tx = anchorX - wx * nextScale;
    transform.ty = anchorY - wy * nextScale;
    requestRender();
  }

  function focusWorldPoint(wx, wy, minScale = 1.35) {
    const nextScale = Math.min(MAX_SCALE, Math.max(transform.scale, minScale));
    transform.scale = nextScale;
    transform.tx = width * 0.5 - wx * nextScale;
    transform.ty = height * 0.5 - wy * nextScale;
    requestRender();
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

    const lineWidth = computeEdgeWidth(edge.strength) * (opts.highlighted ? 1.25 : (opts.isSmallGraph ? 1.05 : 0.82));
    ctx.lineWidth = Math.max(opts.isSmallGraph ? 1 : 0.55, Math.min(5.2, lineWidth));
    if (edge.strength === null) {
      ctx.setLineDash([4, 4]);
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

  function drawNode(node, brightness, sx, sy, radius, alpha, isSelected, isNeighbor, isHovered, isSmallGraph) {
    const meta = getKindMeta(node.kind);
    const knownBrightness = brightness.known;

    ctx.save();
    ctx.globalAlpha = alpha;

    if (isSelected || isHovered || (knownBrightness && (brightness.value >= 0.68 || isSmallGraph) && alpha > 0.45)) {
      const glowRadius = radius * (isSelected ? 4 : isHovered ? 3 : isSmallGraph ? 2.15 : 2.6);
      const glowGrad = ctx.createRadialGradient(sx, sy, radius * 0.2, sx, sy, glowRadius);
      glowGrad.addColorStop(0, isSelected ? 'rgba(102, 222, 206, 0.58)' : meta.glow);
      glowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glowGrad;
      ctx.beginPath();
      ctx.arc(sx, sy, glowRadius, 0, Math.PI * 2);
      ctx.fill();
    }

    if (knownBrightness) {
      ctx.fillStyle = isSelected ? '#ffffff' : meta.color;
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fill();
      if (isNeighbor && !isSelected) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    } else {
      // 指标值未知：暗色空心圆环，与合法零值（小暗实心星）明确区分
      ctx.fillStyle = '#0b1420';
      ctx.strokeStyle = isSelected ? '#ffffff' : meta.color;
      ctx.lineWidth = Math.max(1.4, radius * 0.34);
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // 匿名无日期成员用细虚线外环标识，便于小图中快速识别人物枢纽
    if (node.isDatelessMember && !isSelected) {
      ctx.setLineDash([3, 2.5]);
      ctx.strokeStyle = isNeighbor ? '#66dece' : 'rgba(102, 222, 206, 0.58)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 3, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (isSelected) {
      ctx.strokeStyle = '#66dece';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 5.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(102, 222, 206, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 10.5, 0, Math.PI * 2);
      ctx.stroke();
    } else if (isHovered) {
      ctx.strokeStyle = 'rgba(230, 244, 255, 0.85)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(sx, sy, radius + 3.8, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }

  function drawLabels(items, allowAll = false) {
    if (items.length === 0) return;
    ctx.save();
    ctx.font = '12px system-ui, "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'middle';
    const placed = [];
    const cap = allowAll ? items.length : MAX_DETAIL_LABELS;

    for (let i = 0; i < items.length && placed.length < cap; i += 1) {
      const item = items[i];
      const rawText = item.text;
      const displayText = rawText.length > 16 ? `${rawText.slice(0, 15)}…` : rawText;
      const boxW = Math.min(180, displayText.length * 10.5 + 10);
      const boxH = 18;
      const lx = item.x + item.r + 6;
      const ly = item.y;
      if (lx + boxW < 0 || lx > width || ly + boxH < 0 || ly - boxH > height) continue;

      let overlaps = false;
      if (!item.priority && !allowAll) {
        for (let j = 0; j < placed.length; j += 1) {
          const p = placed[j];
          if (
            lx < p.x + p.w
            && lx + boxW > p.x
            && ly - boxH * 0.5 < p.y + p.h * 0.5
            && ly + boxH * 0.5 > p.y - p.h * 0.5
          ) {
            overlaps = true;
            break;
          }
        }
      }
      if (overlaps) continue;
      placed.push({ x: lx, y: ly, w: boxW, h: boxH });

      ctx.fillStyle = item.priority ? 'rgba(9, 15, 23, 0.92)' : 'rgba(9, 15, 23, 0.72)';
      ctx.fillRect(lx - 3, ly - 9, boxW, 18);
      ctx.fillStyle = item.priority ? '#f2fbff' : 'rgba(224, 236, 248, 0.92)';
      ctx.fillText(displayText, lx + 2, ly);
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
      ctx.fillStyle = 'rgba(145, 166, 187, 0.85)';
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

    const { graph, layout, spatial, filtered, focus, hoveredId, lodMode } = scene;
    const { xs, ys } = layout;
    const visibleMask = filtered.visibleMask;
    const totalVisible = filtered.visibleIndices.length;
    const isSmallGraph = totalVisible <= 120;
    const isTinyGraph = totalVisible <= 12;

    if (totalVisible === 0) {
      ctx.fillStyle = 'rgba(145, 166, 187, 0.85)';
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

    // 星域淡标
    if (layout.sectors.length > 0 && transform.scale < 1.9) {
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
        ctx.strokeStyle = 'rgba(102, 222, 206, 0.08)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, Math.max(16, sr), 0, Math.PI * 2);
        ctx.stroke();
        if (sr > 28) {
          ctx.fillStyle = 'rgba(155, 180, 205, 0.5)';
          ctx.fillText(sec.label, sc.x, sc.y - sr - 10);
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
          ? 0.06
          : isSmallGraph
            ? (edge.strength === null ? 0.28 : 0.22 + edge.strength * 0.32)
            : (0.12 + (edge.strength ?? 0.25) * 0.26);
        const color = `rgba(130, 184, 255, ${alpha.toFixed(3)})`;
        if (drawEdge(edge, xs, ys, { color, highlighted: false, isSmallGraph })) {
          drawnEdges += 1;
        }
      }
      ctx.restore();
    }

    // 2. 选中聚焦的一跳关联边（小关系数时标注边类型）
    if (hasFocus) {
      const drawEdgeText = focus.edgeIndexSet.size <= 14;
      ctx.save();
      ctx.font = '10.5px system-ui, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const eIdx of focus.edgeIndexSet) {
        const edge = graph.edges[eIdx];
        const color = edge.strength === null
          ? 'rgba(102, 222, 206, 0.78)'
          : `rgba(102, 222, 206, ${(0.48 + edge.strength * 0.48).toFixed(3)})`;
        const mid = drawEdge(edge, xs, ys, { color, highlighted: true, isSmallGraph: true });
        if (mid) {
          drawnEdges += 1;
          if (drawEdgeText && edge.kind) {
            ctx.setLineDash([]);
            ctx.fillStyle = 'rgba(9, 15, 23, 0.85)';
            const w = edge.kind.length * 10.5 + 8;
            ctx.fillRect(mid.mx - w * 0.5, mid.my - 8, w, 16);
            ctx.fillStyle = '#9ff5ea';
            ctx.fillText(edge.kind, mid.mx, mid.my);
          }
        }
      }
      ctx.restore();
    }

    // 3. 绘制节点 / 聚簇
    if (mode === 'cluster') {
      const clusters = buildClusterAggregates(graph, layout, inViewport, transform, 54);
      clusterCount = clusters.length;
      for (let i = 0; i < clusters.length; i += 1) {
        const c = clusters[i];
        const meta = getKindMeta(c.dominantKind);
        const r = Math.min(34, 7 + Math.sqrt(c.count) * 2.15);
        ctx.save();
        ctx.globalAlpha = hasFocus ? 0.28 : 0.85;
        const grad = ctx.createRadialGradient(c.screenX, c.screenY, r * 0.15, c.screenX, c.screenY, r * 1.45);
        grad.addColorStop(0, meta.glow);
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(c.screenX, c.screenY, r * 1.45, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = meta.color;
        ctx.globalAlpha = hasFocus ? 0.2 : (0.28 + c.maxBrightness * 0.5);
        ctx.beginPath();
        ctx.arc(c.screenX, c.screenY, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = meta.color;
        ctx.globalAlpha = hasFocus ? 0.28 : 0.72;
        ctx.lineWidth = 1.1;
        ctx.stroke();

        if (c.count >= 2 && r >= 11) {
          ctx.globalAlpha = hasFocus ? 0.4 : 0.96;
          ctx.fillStyle = '#eaf4ff';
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
        const r = 2 + b.value * 3.8;
        drawNode(node, b, sx, sy, r, hasFocus ? 0.25 : 0.92, false, false, idx === hoveredIndex, false);
      }
    } else {
      for (let i = 0; i < inViewport.length; i += 1) {
        const idx = inViewport[i];
        if (idx === selectedIndex || (hasFocus && focus.neighborIndexSet.has(idx))) continue;
        const node = graph.nodes[idx];
        const b = getMetricBrightness(node, idx, scene);
        const sx = xs[idx] * transform.scale + transform.tx;
        const sy = ys[idx] * transform.scale + transform.ty;
        const zoomFactor = Math.min(1.45, Math.max(0.82, Math.sqrt(transform.scale)));
        const radius = isSmallGraph
          ? (node.isDatelessMember ? 6.4 : 4.2 + b.value * 4.4) * Math.min(1.3, Math.max(0.88, zoomFactor))
          : b.known
            ? (1.7 + b.value * 4.6) * zoomFactor
            : 3.1 * Math.min(1.3, Math.max(0.8, Math.sqrt(transform.scale)));
        const alpha = hasFocus
          ? (isSmallGraph ? 0.22 : 0.14)
          : isSmallGraph
            ? (b.known ? (0.78 + b.value * 0.22) : 0.72)
            : b.known
              ? (0.28 + b.value * 0.72)
              : 0.56;
        drawNode(node, b, sx, sy, radius, alpha, false, false, idx === hoveredIndex, isSmallGraph);

        const shouldLabel = !hasFocus && mode === 'detail' && (
          isTinyGraph
          || (totalVisible <= 90 && transform.scale >= 0.45)
          || (transform.scale >= 0.92 && b.value >= 0.56)
        );
        if (shouldLabel) {
          labelItems.push({
            x: sx,
            y: sy,
            r: radius,
            text: node.label ?? node.id,
            priority: idx === hoveredIndex || node.isDatelessMember,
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
          ? (node.isDatelessMember ? 7.2 : 5.2 + b.value * 3.8)
          : Math.max(3.6, (2.2 + b.value * 4.6) * Math.min(1.4, Math.max(0.85, Math.sqrt(transform.scale))));
        drawNode(node, b, sx, sy, radius, 0.98, false, true, nIdx === hoveredIndex, isSmallGraph);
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
      const radius = Math.max(6.2, (isSmallGraph ? 6.5 : 3.6) + selB.value * (isSmallGraph ? 3.5 : 5.2));
      drawNode(sel, selB, sx, sy, radius, 1, true, false, false, isSmallGraph);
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
        r: 7,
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
  }

  return {
    setSize,
    setScene,
    fitBounds,
    fitIndices,
    panBy,
    zoomAt,
    focusWorldPoint,
    worldToScreen,
    screenToWorld,
    getTransform: () => ({ ...transform }),
    getSize: () => ({ width, height, dpr }),
    requestRender,
    renderNow,
    destroy,
  };
}
