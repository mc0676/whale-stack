import {
  KIND_SET,
  SNAPSHOT_VERSION,
  UNKNOWN_SCOPE_KEY,
  VALID_KINDS,
  computeBrightness,
  isNonNegativeFinite,
  isValidTimestamp,
  normalizeTextField,
} from './constants.mjs';

function createEmptyDiagnostics() {
  return {
    versionStatus: 'ok',
    rawVersion: SNAPSHOT_VERSION,
    invalidPayload: false,
    invalidNodesArray: false,
    invalidEdgesArray: false,
    invalidNodeEntries: 0,
    invalidNodeIds: 0,
    duplicateNodeIds: 0,
    duplicateIdSamples: [],
    unknownKindCount: 0,
    unknownLabelCount: 0,
    unknownScopeCount: 0,
    unknownCreatedAtCount: 0,
    unknownLastUsedAtCount: 0,
    unknownHitsUsedCount: 0,
    unknownHitsInjectedCount: 0,
    unknownHitsRetrievedCount: 0,
    unknownSummaryCount: 0,
    unknownSourceLabelCount: 0,
    invalidEdgeEntries: 0,
    brokenEdges: 0,
    selfLoopEdges: 0,
    clampedStrengthCount: 0,
    unknownStrengthCount: 0,
    unknownEdgeKindCount: 0,
  };
}

function buildEmptyGraph(diagnostics, asOf = null, total = null, count = null) {
  return {
    versionStatus: diagnostics.versionStatus,
    rawVersion: diagnostics.rawVersion,
    asOf,
    total,
    count,
    nodes: [],
    edges: [],
    nodeById: new Map(),
    nodeIndexById: new Map(),
    incidentEdgesByIndex: [],
    degree: new Uint32Array(0),
    maxHitsUsed: 0,
    maxDegree: 0,
    knownHitsUsedCount: 0,
    positiveHitsUsedCount: 0,
    allHitsUsedZero: false,
    datelessMemberCount: 0,
    datedNodeCount: 0,
    overview: {
      longTermCount: 0,
      dailyDigestCount: 0,
      openLoopCount: 0,
      personHubCount: 0,
      personRecordCount: 0,
      usedCount: 0,
      injectedCount: 0,
      retrievedCount: 0,
      toolReadCount: 0,
      toolUsedCount: 0,
      hasDailyDigest: false,
      hasDatedRecords: false,
      hasRawDailyTranscript: false,
    },
    scopes: [],
    hasUnknownScope: false,
    kindsPresent: [],
    timeRange: { minCreatedAt: null, maxCreatedAt: null },
    diagnostics,
  };
}

function parseSourceMetrics(sourceLabel) {
  if (typeof sourceLabel !== 'string' || sourceLabel.length === 0) {
    return { toolReads: null, toolUsed: null };
  }
  const readMatch = /查询返回\s*(\d+)/.exec(sourceLabel);
  const usedMatch = /回答匹配\s*(\d+)/.exec(sourceLabel);
  const toolReads = readMatch ? Number(readMatch[1]) : null;
  const toolUsed = usedMatch ? Number(usedMatch[1]) : null;
  return {
    toolReads: isNonNegativeFinite(toolReads) ? toolReads : null,
    toolUsed: isNonNegativeFinite(toolUsed) ? toolUsed : null,
  };
}

function classifyNodeCategory(node) {
  if (node.isDatelessMember) return 'person_hub';
  if (node.scope === '当天记忆') return 'daily_digest';
  if (node.scope === '未完事项') return 'open_loop';
  return 'long_term';
}

function classifyUsageState(node) {
  if ((node.hitsUsed !== null && node.hitsUsed > 0) || (node.toolUsed !== null && node.toolUsed > 0)) {
    return 'used';
  }
  if (node.hitsInjected !== null && node.hitsInjected > 0) {
    return 'injected';
  }
  if ((node.hitsRetrieved !== null && node.hitsRetrieved > 0) || (node.toolReads !== null && node.toolReads > 0)) {
    return 'retrieved';
  }
  if (node.hitsUsed === 0) {
    return 'unused';
  }
  return 'unknown';
}

function detectDatelessMember(node) {
  if (node.kind !== 'person' || node.createdAt !== null) return false;
  if (typeof node.sourceLabel === 'string' && node.sourceLabel.includes('匿名')) return true;
  if (/^p\d+$/.test(node.id) && node.summary === null && node.hitsUsed === null) return true;
  if (
    node.summary === null
    && node.hitsUsed === null
    && node.hitsInjected === null
    && node.hitsRetrieved === null
  ) {
    return true;
  }
  return false;
}

/**
 * 纯函数：归一化外部传入的记忆星图快照。
 * - 不修改原对象，任何异常输入均安全降级不抛错。
 * - 严格不推断新关系；仅保留两端均存在且非自环的有效边。
 * - 严格区分合法 0 值与缺失/未知值（null）。
 */
export function normalizeSnapshot(input) {
  const diagnostics = createEmptyDiagnostics();

  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    diagnostics.versionStatus = 'missing';
    diagnostics.rawVersion = undefined;
    diagnostics.invalidPayload = true;
    return buildEmptyGraph(diagnostics, null);
  }

  diagnostics.rawVersion = input.version;
  if (input.version === undefined || input.version === null) {
    diagnostics.versionStatus = 'missing';
  } else if (input.version !== SNAPSHOT_VERSION) {
    diagnostics.versionStatus = 'mismatch';
  }

  const asOf = isValidTimestamp(input.asOf) ? input.asOf : null;
  const total = Number.isSafeInteger(input.total) && input.total >= 0 ? input.total : null;
  const count = Number.isSafeInteger(input.count) && input.count >= 0 ? input.count : null;

  let rawNodes = [];
  if (Array.isArray(input.nodes)) {
    rawNodes = input.nodes;
  } else if (input.nodes !== undefined && input.nodes !== null) {
    diagnostics.invalidNodesArray = true;
  }

  let rawEdges = [];
  if (Array.isArray(input.edges)) {
    rawEdges = input.edges;
  } else if (input.edges !== undefined && input.edges !== null) {
    diagnostics.invalidEdgesArray = true;
  }

  const nodes = [];
  const nodeById = new Map();
  const nodeIndexById = new Map();
  const scopeSet = new Set();
  const kindSetPresent = new Set();
  let hasUnknownScope = false;
  let maxHitsUsed = 0;
  let knownHitsUsedCount = 0;
  let positiveHitsUsedCount = 0;
  let datelessMemberCount = 0;
  let datedNodeCount = 0;
  let minCreatedAt = null;
  let maxCreatedAt = null;

  for (let i = 0; i < rawNodes.length; i += 1) {
    const raw = rawNodes[i];
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
      diagnostics.invalidNodeEntries += 1;
      continue;
    }

    const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : null;
    if (!id) {
      diagnostics.invalidNodeIds += 1;
      continue;
    }

    if (nodeById.has(id)) {
      diagnostics.duplicateNodeIds += 1;
      if (diagnostics.duplicateIdSamples.length < 5) {
        diagnostics.duplicateIdSamples.push(id);
      }
      continue;
    }

    const rawKind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
    const kind = KIND_SET.has(rawKind) ? rawKind : 'unknown';
    if (kind === 'unknown') diagnostics.unknownKindCount += 1;
    kindSetPresent.add(kind);

    const label = normalizeTextField(raw.label);
    if (label === null) diagnostics.unknownLabelCount += 1;

    const scope = normalizeTextField(raw.scope);
    if (scope === null) {
      diagnostics.unknownScopeCount += 1;
      hasUnknownScope = true;
    } else {
      scopeSet.add(scope);
    }

    const createdAt = isValidTimestamp(raw.createdAt) ? raw.createdAt : null;
    if (createdAt === null) {
      diagnostics.unknownCreatedAtCount += 1;
    } else {
      datedNodeCount += 1;
      if (minCreatedAt === null || createdAt < minCreatedAt) minCreatedAt = createdAt;
      if (maxCreatedAt === null || createdAt > maxCreatedAt) maxCreatedAt = createdAt;
    }

    const lastUsedAt = isValidTimestamp(raw.lastUsedAt) ? raw.lastUsedAt : null;
    if (lastUsedAt === null) diagnostics.unknownLastUsedAtCount += 1;

    const hitsRetrieved = isNonNegativeFinite(raw.hitsRetrieved) ? raw.hitsRetrieved : null;
    if (hitsRetrieved === null) diagnostics.unknownHitsRetrievedCount += 1;

    const hitsInjected = isNonNegativeFinite(raw.hitsInjected) ? raw.hitsInjected : null;
    if (hitsInjected === null) diagnostics.unknownHitsInjectedCount += 1;

    const hitsUsed = isNonNegativeFinite(raw.hitsUsed) ? raw.hitsUsed : null;
    if (hitsUsed === null) {
      diagnostics.unknownHitsUsedCount += 1;
    } else {
      knownHitsUsedCount += 1;
      if (hitsUsed > 0) positiveHitsUsedCount += 1;
      if (hitsUsed > maxHitsUsed) {
        maxHitsUsed = hitsUsed;
      }
    }

    const summary = normalizeTextField(raw.summary);
    if (summary === null) diagnostics.unknownSummaryCount += 1;

    const sourceLabel = normalizeTextField(raw.sourceLabel);
    if (sourceLabel === null) diagnostics.unknownSourceLabelCount += 1;
    const { toolReads, toolUsed } = parseSourceMetrics(sourceLabel);

    const index = nodes.length;
    const node = {
      index,
      id,
      kind,
      rawKind: rawKind || null,
      label,
      scope,
      scopeKey: scope === null ? UNKNOWN_SCOPE_KEY : scope,
      createdAt,
      lastUsedAt,
      hitsRetrieved,
      hitsInjected,
      hitsUsed,
      toolReads,
      toolUsed,
      summary,
      sourceLabel,
      isDatelessMember: false,
      category: 'long_term',
      usageState: 'unknown',
      brightness: { value: 0.16, norm: 0, logScore: null, known: false },
      searchBlob: [id, label || '', scope || '', sourceLabel || '', summary || '']
        .join('\n')
        .toLowerCase(),
    };
    node.isDatelessMember = detectDatelessMember(node);
    node.category = classifyNodeCategory(node);
    node.usageState = classifyUsageState(node);
    if (node.isDatelessMember) datelessMemberCount += 1;

    nodes.push(node);
    nodeById.set(id, node);
    nodeIndexById.set(id, index);
  }

  for (let i = 0; i < nodes.length; i += 1) {
    nodes[i].brightness = computeBrightness(nodes[i].hitsUsed, maxHitsUsed);
  }

  const incidentEdgesByIndex = Array.from({ length: nodes.length }, () => []);
  const degree = new Uint32Array(nodes.length);
  const edges = [];

  for (let i = 0; i < rawEdges.length; i += 1) {
    const raw = rawEdges[i];
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
      diagnostics.invalidEdgeEntries += 1;
      continue;
    }

    const from = typeof raw.from === 'string' && raw.from.trim().length > 0 ? raw.from : null;
    const to = typeof raw.to === 'string' && raw.to.trim().length > 0 ? raw.to : null;
    if (!from || !to) {
      diagnostics.brokenEdges += 1;
      continue;
    }

    const fromIndex = nodeIndexById.get(from);
    const toIndex = nodeIndexById.get(to);
    if (fromIndex === undefined || toIndex === undefined) {
      diagnostics.brokenEdges += 1;
      continue;
    }

    if (fromIndex === toIndex) {
      diagnostics.selfLoopEdges += 1;
      continue;
    }

    let strength = null;
    if (typeof raw.strength === 'number' && Number.isFinite(raw.strength)) {
      if (raw.strength < 0) {
        strength = 0;
        diagnostics.clampedStrengthCount += 1;
      } else if (raw.strength > 1) {
        strength = 1;
        diagnostics.clampedStrengthCount += 1;
      } else {
        strength = raw.strength;
      }
    } else {
      diagnostics.unknownStrengthCount += 1;
    }

    const kind = normalizeTextField(raw.kind);
    if (kind === null) diagnostics.unknownEdgeKindCount += 1;

    const edgeIndex = edges.length;
    edges.push({
      index: edgeIndex,
      from,
      to,
      fromIndex,
      toIndex,
      kind,
      strength,
    });

    incidentEdgesByIndex[fromIndex].push(edgeIndex);
    incidentEdgesByIndex[toIndex].push(edgeIndex);
    degree[fromIndex] += 1;
    degree[toIndex] += 1;
  }

  let maxDegree = 0;
  for (let i = 0; i < degree.length; i += 1) {
    if (degree[i] > maxDegree) maxDegree = degree[i];
  }

  const allHitsUsedZero = nodes.length > 0 && knownHitsUsedCount > 0 && positiveHitsUsedCount === 0;

  let longTermCount = 0;
  let dailyDigestCount = 0;
  let openLoopCount = 0;
  let personHubCount = 0;
  let personRecordCount = 0;
  let usedCount = 0;
  let injectedCount = 0;
  let retrievedCount = 0;
  let toolReadCount = 0;
  let toolUsedCount = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.category === 'person_hub') personHubCount += 1;
    else if (node.category === 'daily_digest') dailyDigestCount += 1;
    else if (node.category === 'open_loop') openLoopCount += 1;
    else {
      longTermCount += 1;
      if (node.kind === 'person') personRecordCount += 1;
    }
    if (node.usageState === 'used') usedCount += 1;
    if (node.hitsInjected !== null && node.hitsInjected > 0) injectedCount += 1;
    if ((node.hitsRetrieved !== null && node.hitsRetrieved > 0) || (node.toolReads !== null && node.toolReads > 0)) {
      retrievedCount += 1;
    }
    if (node.toolReads !== null && node.toolReads > 0) toolReadCount += 1;
    if (node.toolUsed !== null && node.toolUsed > 0) toolUsedCount += 1;
  }

  const overview = {
    longTermCount,
    dailyDigestCount,
    openLoopCount,
    personHubCount,
    personRecordCount,
    usedCount,
    injectedCount,
    retrievedCount,
    toolReadCount,
    toolUsedCount,
    hasDailyDigest: dailyDigestCount > 0,
    hasDatedRecords: datedNodeCount > 0,
    hasRawDailyTranscript: false,
  };

  const scopes = Array.from(scopeSet).sort((a, b) => a.localeCompare(b));
  const kindsPresent = VALID_KINDS.filter(k => kindSetPresent.has(k));
  if (kindSetPresent.has('unknown')) kindsPresent.push('unknown');

  return {
    versionStatus: diagnostics.versionStatus,
    rawVersion: diagnostics.rawVersion,
    asOf,
    total,
    count,
    nodes,
    edges,
    nodeById,
    nodeIndexById,
    incidentEdgesByIndex,
    degree,
    maxHitsUsed,
    maxDegree,
    knownHitsUsedCount,
    positiveHitsUsedCount,
    allHitsUsedZero,
    datelessMemberCount,
    datedNodeCount,
    overview,
    scopes,
    hasUnknownScope,
    kindsPresent,
    timeRange: { minCreatedAt, maxCreatedAt },
    diagnostics,
  };
}
