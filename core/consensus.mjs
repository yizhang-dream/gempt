import { createHash } from 'node:crypto';
import { getSharedBreaker, isQuotaLimitError, modelBreakerKey } from './runners/circuit-breaker.mjs';
import { estimateUsageCostUsd, roundUsd } from './pricing.mjs';
import { normalizeUsage } from './token-usage.mjs';

export const VALID_CONSULT_MODES = Object.freeze(['consult', 'consensus', 'challenge', 'codereview']);
export const VALID_CONSULT_MODES_SET = new Set(VALID_CONSULT_MODES);
export const DEFAULT_CONSENSUS_CONCURRENCY = 4;
export const DEFAULT_CONSENSUS_MAX_MODELS = 4;

const SEVERITY_ORDER = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have', 'will',
  'should', 'could', 'would', 'about', 'when', 'where', 'what', 'which', 'there', 'their',
  'them', 'then', 'than', 'also', 'only', 'just', 'more', 'most', 'some', 'such', 'each',
  'over', 'under', 'does', 'not', 'are', 'was', 'were', 'been', 'being', 'can', 'may',
  'must', 'use', 'using', 'used', 'make', 'made', 'need', 'needs', 'check', 'ensure',
]);

export function normalizeConsultMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'consult';
  const mode = String(raw).trim().toLowerCase();
  if (!VALID_CONSULT_MODES_SET.has(mode)) {
    throw new Error(`Invalid consult mode '${raw}'. Expected one of: ${VALID_CONSULT_MODES.join(', ')}.`);
  }
  return mode;
}

export function validateConsultSelection(args) {
  const mode = normalizeConsultMode(args.mode);
  if (args.model !== undefined && args.models !== undefined) {
    throw new Error('Specify either model or models, never both.');
  }
  if (args.model !== undefined && mode !== 'consult') {
    throw new Error('Use models: [...] for multi-model modes or mode: "consult" with a single model.');
  }
  if (args.models !== undefined && !Array.isArray(args.models)) {
    throw new Error('Invalid models: expected an array of model IDs.');
  }
  return mode;
}

function modelProviderPrefix(modelId) {
  const clean = String(modelId || '').trim().toLowerCase();
  const slash = clean.indexOf('/');
  return slash > 0 ? clean.slice(0, slash) : clean.split(/[-_:]/, 1)[0] || 'unknown';
}

function dedupeStrings(items) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function selectConsultationModels({
  mode = 'consult',
  explicitModels = [],
  primaryModel = '',
  fallbackModels = [],
  availableModels = [],
  maxModels = DEFAULT_CONSENSUS_MAX_MODELS,
} = /** @type {Record<string, any>} */ ({})) {
  const cleanMode = normalizeConsultMode(mode);
  const cap = Number.isInteger(maxModels) && maxModels >= 1 ? maxModels : DEFAULT_CONSENSUS_MAX_MODELS;
  const warnings = [];
  const explicit = dedupeStrings(explicitModels);

  if (explicit.length > 0) {
    if (explicit.length > cap) {
      warnings.push(`Truncated explicit models list from ${explicit.length} to ${cap} for mode='${cleanMode}'.`);
      return { models: explicit.slice(0, cap), warnings };
    }
    return { models: explicit, warnings };
  }

  const primary = typeof primaryModel === 'string' ? primaryModel.trim() : '';
  const fallbacks = dedupeStrings(fallbackModels);
  const available = dedupeStrings(availableModels);

  if (cleanMode === 'consult' || cleanMode === 'challenge') {
    return { models: primary ? [primary] : fallbacks.slice(0, 1), warnings };
  }

  // For consensus and codereview without explicit models, prefer heterogeneous providers up to cap.
  const pool = dedupeStrings([primary, ...fallbacks, ...available]);
  if (pool.length <= 1) {
    if (cleanMode === 'consensus' && pool.length === 1) {
      warnings.push('Only 1 model available for consensus; pass `models` with 2-4 heterogeneous models for multi-model synthesis.');
    }
    return { models: pool, warnings };
  }

  const selected = [];
  const usedProviders = new Set();
  const deferred = [];

  for (const candidate of pool) {
    const provider = modelProviderPrefix(candidate);
    if (!usedProviders.has(provider)) {
      usedProviders.add(provider);
      selected.push(candidate);
      if (selected.length >= cap) break;
    } else {
      deferred.push(candidate);
    }
  }
  for (const candidate of deferred) {
    if (selected.length >= cap) break;
    selected.push(candidate);
  }
  return { models: selected, warnings };
}

export function buildModePromptConfig(mode, { baseInstructions = '', tier = '' } = /** @type {Record<string, any>} */ ({})) {
  const cleanMode = normalizeConsultMode(mode);
  const base = String(baseInstructions || '').trim();
  if (cleanMode === 'consult') {
    return { instructions: base, userSuffix: '' };
  }

  if (cleanMode === 'consensus') {
    const modePrompt = [
      'You are participating in an independent multi-model consensus consultation.',
      'Reason independently without hedging away your verdict.',
      'Format your response with these exact labeled sections so it can be synthesized across models:',
      '- Stance: <support | oppose | conditional | neutral> — one-sentence position',
      '- Confidence: <high | medium | low> (<0-100%>)',
      '- Key Points: 2-5 concise bullet points backed by concrete evidence or reasoning',
      '- Risks / Trade-offs: 1-3 concrete caveats or failure modes',
      '- Recommendation: clear, actionable verdict',
    ].join('\n');
    return {
      instructions: [base, modePrompt].filter(Boolean).join('\n\n'),
      userSuffix: [
        '## Consensus Response Format',
        'Provide your independent assessment using explicit labels: `Stance:`, `Confidence:`, `Key Points:`, `Risks / Trade-offs:`, and `Recommendation:`.',
      ].join('\n'),
    };
  }

  if (cleanMode === 'challenge') {
    const modePrompt = [
      'You are acting as a rigorous adversarial reviewer (devil\'s advocate).',
      'Your job is to stress-test every assumption, premise, architecture choice, and edge case in the user\'s proposal.',
      'Do NOT flatter or rubber-stamp. Actively search for counterexamples, race conditions, security/operational blind spots, hidden coupling, and failure modes.',
      'Even if parts are sound, explicitly identify the exact boundary conditions that would break them.',
      'Format your response with:',
      '- Stance: <oppose | conditional | support> — adversarial summary',
      '- Confidence: <high | medium | low> (<0-100%>)',
      '- ## Challenged Assumptions (bullet list)',
      '- ## Edge Cases & Failure Modes (bullet list)',
      '- ## Blind Spots & Counterexamples (bullet list)',
      '- ## Stress-Test Verdict (concrete mitigations or go/no-go conditions)',
    ].join('\n');
    return {
      instructions: [base, modePrompt].filter(Boolean).join('\n\n'),
      userSuffix: [
        '## Adversarial Challenge Mandate',
        'Stress-test this proposal as a devil\'s advocate. List challenged assumptions, concrete edge cases/failure modes, blind spots/counterexamples, and your stress-test verdict.',
      ].join('\n'),
    };
  }

  // codereview
  const reviewPrompt = [
    'You are performing a structured engineering code audit.',
    'Evaluate across four explicit audit dimensions: Bugs & Correctness, Security, Performance, and Edge Cases & Error Handling.',
    'Every finding MUST include a severity tag (`[CRITICAL]`, `[HIGH]`, `[MEDIUM]`, or `[LOW]`), category (`[BUG]`, `[SECURITY]`, `[PERF]`, or `[EDGE_CASE]`), exact `file:line` citation whenever files are provided, concrete failure impact, and a minimal fix.',
    'Format your response with:',
    '- Stance: <support | conditional | oppose> (approve / approve-with-fixes / request-changes)',
    '- Confidence: <high | medium | low> (<0-100%>)',
    '- ## Findings (bullet list: `- [SEVERITY] [CATEGORY] path:line — description & concrete fix`)',
    '- ## Key Points (summary of most critical issues or verified invariants)',
    '- ## Overall Assessment (concrete merge recommendation)',
    tier === 'chore' ? 'Keep explanations terse and high-signal.' : '',
  ].filter(Boolean).join('\n');
  return {
    instructions: [base, reviewPrompt].filter(Boolean).join('\n\n'),
    userSuffix: [
      '## Code Review Audit Rubric',
      'Audit for Bugs, Security, Performance, and Edge Cases. Cite `file:line` and tag each finding with `[CRITICAL|HIGH|MEDIUM|LOW]` and `[BUG|SECURITY|PERF|EDGE_CASE]`.',
    ].join('\n'),
  };
}

export function augmentMessagesForMode(mode, messages = []) {
  const cleanMode = normalizeConsultMode(mode);
  if (cleanMode === 'consult') return messages;
  const { userSuffix } = buildModePromptConfig(cleanMode);
  if (!userSuffix) return messages;
  const cloned = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  for (let i = cloned.length - 1; i >= 0; i -= 1) {
    if (cloned[i]?.role === 'user' && typeof cloned[i].content === 'string') {
      cloned[i].content = `${cloned[i].content.trimEnd()}\n\n${userSuffix}`;
      return cloned;
    }
  }
  cloned.push({ role: 'user', content: userSuffix });
  return cloned;
}

function classifyStance(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (!lower) return 'neutral';
  if (/\b(?:oppose|disagree|reject|no|avoid|block|unsafe|request[_\s-]?changes|do not|don't|against|fail)\b/.test(lower)) {
    return 'oppose';
  }
  if (/\b(?:conditional|mixed|caution|depends|partial|caveat|with fixes|needs work|qualified)\b/.test(lower)) {
    return 'conditional';
  }
  if (/\b(?:support|agree|approve|yes|recommend|proceed|safe|lgtm|accept|favor|favour|pass)\b/.test(lower)) {
    return 'support';
  }
  return 'neutral';
}

function parseConfidence(text) {
  const lineMatch = text.match(/(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?confidence\s*[:=-]\s*(?:\*\*)?([^\n]+)|(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?confidence(?:\*\*)?\s*[:=-]\s*([^\n]+)/i);
  const raw = (lineMatch?.[1] || lineMatch?.[2] || '').replace(/\*\*/g, '').trim();
  if (!raw) return { confidence_score: 0.6, confidence_label: 'medium', raw_confidence: '' };

  const pct = raw.match(/(\d+(?:\.\d+)?)\s*%/);
  let score = null;
  if (pct) {
    score = Math.max(0, Math.min(1, Number(pct[1]) / 100));
  } else {
    const ratio = raw.match(/(\d+(?:\.\d+)?)\s*\/\s*10\b/);
    if (ratio) {
      score = Math.max(0, Math.min(1, Number(ratio[1]) / 10));
    } else {
      const dec = raw.match(/\b(0(?:\.\d+)?|1(?:\.0+)?)\b/);
      if (dec) score = Math.max(0, Math.min(1, Number(dec[1])));
    }
  }

  let label = 'medium';
  if (/\bhigh\b/i.test(raw)) {
    label = 'high';
    if (score === null) score = 0.85;
  } else if (/\blow\b/i.test(raw)) {
    label = 'low';
    if (score === null) score = 0.35;
  } else if (/\bmedium|moderate\b/i.test(raw)) {
    label = 'medium';
    if (score === null) score = 0.6;
  } else if (score !== null) {
    label = score >= 0.75 ? 'high' : score <= 0.45 ? 'low' : 'medium';
  } else {
    score = 0.6;
  }
  return {
    confidence_score: Number(score.toFixed(2)),
    confidence_label: label,
    raw_confidence: raw,
  };
}

function extractSectionBullets(text, headingPatterns, maxItems = 6) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  let inSection = false;
  const headingRes = headingPatterns.map((p) => (p instanceof RegExp ? p : new RegExp(p, 'i')));

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const cleanedLine = line.replace(/\*\*/g, '');
    const isMarkdownHeading = /^#{1,4}\s+/.test(cleanedLine);
    const isLabeledHeader = !isMarkdownHeading
      && /^(?:[-*]\s*)?(?:stance|position|confidence|key points?|findings?|risks?(?:\s*[/&]\s*trade-?offs?)?|trade-?offs?|caveats?|recommendation|verdict|overall assessment|challenged assumptions?|edge cases?(?:\s*[/&]\s*failure modes?)?|failure modes?|blind spots?(?:\s*[/&]\s*counterexamples?)?|stress-?test verdict)\s*:/i.test(cleanedLine);

    if (isMarkdownHeading || isLabeledHeader) {
      let label = '';
      let inlineRest = '';
      if (isMarkdownHeading) {
        label = cleanedLine.replace(/^#{1,4}\s+/, '').replace(/:\s*$/, '').trim();
      } else {
        const colonIdx = cleanedLine.indexOf(':');
        label = cleanedLine.slice(0, colonIdx).replace(/^[-*]\s*/, '').trim();
        inlineRest = cleanedLine.slice(colonIdx + 1).trim();
      }
      if (headingRes.some((re) => re.test(label))) {
        inSection = true;
        if (inlineRest && !/^[-*#]/.test(inlineRest)) {
          items.push(inlineRest.replace(/^[-*•]\s*/, '').trim());
        }
        continue;
      }
      if (inSection) inSection = false;
      continue;
    }

    if (!inSection || !line) continue;
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (bullet) {
      items.push(bullet[1].trim());
    } else if (items.length === 0) {
      items.push(line);
    }
    if (items.length >= maxItems) break;
  }
  return dedupeStrings(items).slice(0, maxItems);
}

function extractLabeledLine(text, labels) {
  const group = labels.join('|');
  const re = new RegExp(`(?:^|\\n)\\s*(?:[-*]\\s*)?(?:\\*\\*)?(?:${group})(?:\\*\\*)?\\s*[:=-]\\s*(?:\\*\\*)?\\s*([^\\n]+)`, 'i');
  const match = String(text || '').match(re);
  return match ? match[1].replace(/\*\*/g, '').trim() : '';
}

function normalizeSeverity(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower === 'critical' || lower === 'p0' || lower === 'blocker') return 'critical';
  if (lower === 'high' || lower === 'p1' || lower === 'major') return 'high';
  if (lower === 'medium' || lower === 'med' || lower === 'p2' || lower === 'moderate') return 'medium';
  return 'low';
}

function normalizeCategory(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (/sec|xss|sql|auth|inject|csrf|secret|vuln/.test(lower)) return 'security';
  if (/perf|latenc|mem|cpu|slow|n\+1|alloc|complex/.test(lower)) return 'performance';
  if (/edge|bound|null|error|retry|race|timeout|empty/.test(lower)) return 'edge_case';
  return 'bug';
}

export function parseCodeReviewFindings(text, model = '') {
  const findings = [];
  const lines = String(text || '').split(/\r?\n/);
  const sevTagRe = /\[?(CRITICAL|HIGH|MEDIUM|LOW|P0|P1|P2|P3)\]?/i;
  const catTagRe = /\[(BUG|BUGS|SECURITY|PERF|PERFORMANCE|EDGE_CASE|EDGE[\s_-]?CASE|CORRECTNESS|ERROR[\s_-]?HANDLING)\]/i;
  const locRe = /\b([A-Za-z0-9_./-]+\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|go|rs|java|rb|php|sh|json|yml|yaml|sql|c|cpp|h|hpp)(?::\d+(?:-\d+)?)?)/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^#{1,4}\s/.test(line)) continue;
    const isBullet = /^(?:[-*•]|\d+[.)])\s+/.test(line);
    const hasExplicitTag = /\[(CRITICAL|HIGH|MEDIUM|LOW|P0|P1|P2|P3)\]/i.test(line);
    if (!hasExplicitTag && !(isBullet && /\b(?:CRITICAL|HIGH|MEDIUM|LOW)\b\s*[:\-–—]/i.test(line))) {
      continue;
    }
    const sevMatch = line.match(sevTagRe);
    const catMatch = line.match(catTagRe);
    const locMatch = line.match(locRe);
    const cleaned = line
      .replace(/^(?:[-*•]|\d+[.)])\s+/, '')
      .replace(/\[(CRITICAL|HIGH|MEDIUM|LOW|P0|P1|P2|P3)\]/gi, '')
      .replace(/\[(BUG|BUGS|SECURITY|PERF|PERFORMANCE|EDGE_CASE|EDGE[\s_-]?CASE|CORRECTNESS|ERROR[\s_-]?HANDLING)\]/gi, '')
      .replace(/^\s*[:\-–—]+\s*/, '')
      .trim();

    findings.push({
      severity: normalizeSeverity(sevMatch?.[1] || 'medium'),
      category: normalizeCategory(catMatch?.[1] || cleaned),
      location: locMatch?.[1] || '',
      summary: cleaned || line,
      ...(model ? { model } : {}),
    });
  }
  return findings;
}

export function parseModelOpinion(text, { mode = 'consult', model = '' } = /** @type {Record<string, any>} */ ({})) {
  const rawText = String(text || '').trim();
  const rawStance = extractLabeledLine(rawText, ['stance', 'position', 'verdict', 'overall assessment']);
  const recommendation = extractLabeledLine(rawText, ['recommendation', 'stress-?test verdict', 'verdict', 'overall assessment', 'conclusion'])
    || extractSectionBullets(rawText, ['recommendation', 'stress-?test verdict', 'overall assessment'], 1)[0]
    || rawText.split(/\r?\n/).find((l) => l.trim() && !/^#/.test(l.trim()))?.trim()
    || '';

  const stance = classifyStance(rawStance || recommendation || rawText.slice(0, 300));
  const confidence = parseConfidence(rawText);

  let keyPoints = extractSectionBullets(rawText, ['key points?', 'arguments?', 'findings?', 'summary'], 6);
  if (!keyPoints.length) {
    keyPoints = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^(?:[-*•]|\d+[.)])\s+/.test(l) && !/^(?:[-*•])\s*(?:stance|confidence)\s*:/i.test(l))
      .map((l) => l.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
      .slice(0, 5);
  }
  if (!keyPoints.length && rawText) {
    keyPoints = [rawText.slice(0, 240)];
  }

  const risks = extractSectionBullets(rawText, ['risks?', 'trade-?offs?', 'caveats?', 'edge cases?', 'failure modes?', 'blind spots?'], 5);
  /** @type {Record<string, any>} */
  const opinion = {
    model,
    stance,
    raw_stance: rawStance,
    ...confidence,
    key_points: keyPoints,
    risks,
    recommendation,
  };

  if (mode === 'codereview') {
    opinion.findings = parseCodeReviewFindings(rawText, model);
  }
  if (mode === 'challenge') {
    opinion.challenged_assumptions = extractSectionBullets(rawText, ['challenged assumptions?', 'assumptions?'], 6);
    opinion.failure_modes = extractSectionBullets(rawText, ['edge cases?', 'failure modes?'], 6);
    opinion.blind_spots = extractSectionBullets(rawText, ['blind spots?', 'counterexamples?'], 6);
  }
  return opinion;
}

function tokenizeForOverlap(text) {
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOPWORDS.has(tok));
  return new Set(tokens);
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function clusterPointsAcrossModels(succeededResponses) {
  const clusters = [];
  for (const resp of succeededResponses) {
    const points = resp.opinion?.key_points || [];
    for (const point of points) {
      const tokens = tokenizeForOverlap(point);
      let matched = null;
      let bestSim = 0;
      for (const cluster of clusters) {
        const sim = jaccardSimilarity(tokens, cluster.tokens);
        if (sim >= 0.3 && sim > bestSim) {
          bestSim = sim;
          matched = cluster;
        }
      }
      if (matched) {
        if (!matched.models.includes(resp.model)) {
          matched.models.push(resp.model);
          matched.variants.push({ model: resp.model, text: point });
          for (const tok of tokens) matched.tokens.add(tok);
        }
      } else {
        clusters.push({
          text: point,
          tokens: new Set(tokens),
          models: [resp.model],
          variants: [{ model: resp.model, text: point }],
        });
      }
    }
  }
  return clusters;
}

function aggregateCodeReviewFindings(succeededResponses) {
  const groups = [];
  for (const resp of succeededResponses) {
    const findings = resp.opinion?.findings || [];
    for (const finding of findings) {
      const tokens = tokenizeForOverlap(`${finding.location} ${finding.summary}`);
      let matched = null;
      for (const group of groups) {
        const sameLoc = Boolean(finding.location && group.location && finding.location === group.location);
        const sim = jaccardSimilarity(tokens, group.tokens);
        if ((sameLoc && sim >= 0.25) || sim >= 0.45) {
          matched = group;
          break;
        }
      }
      if (matched) {
        if (!matched.corroborated_by.includes(resp.model)) {
          matched.corroborated_by.push(resp.model);
        }
        if (SEVERITY_ORDER[finding.severity] < SEVERITY_ORDER[matched.severity]) {
          matched.severity = finding.severity;
        }
      } else {
        groups.push({
          severity: finding.severity,
          category: finding.category,
          location: finding.location,
          summary: finding.summary,
          corroborated_by: [resp.model],
          tokens,
        });
      }
    }
  }
  groups.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const corrDiff = b.corroborated_by.length - a.corroborated_by.length;
    if (corrDiff !== 0) return corrDiff;
    return a.location.localeCompare(b.location) || a.summary.localeCompare(b.summary);
  });
  const severityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  const findings = groups.map(({ tokens: _tokens, ...item }) => {
    severityCounts[item.severity] = (severityCounts[item.severity] || 0) + 1;
    return item;
  });
  return { findings, severity_counts: severityCounts };
}

function sumUsage(responses) {
  let input = 0;
  let cached = 0;
  let output = 0;
  let total = 0;
  let any = false;
  for (const resp of responses) {
    const u = resp.usage;
    if (!u || typeof u !== 'object') continue;
    const inTok = Number(u.input_tokens ?? 0) || 0;
    const cachedTok = Number(u.cached_input_tokens ?? 0) || 0;
    const outTok = Number(u.output_tokens ?? 0) || 0;
    const totTok = Number(u.total_tokens ?? (inTok + outTok)) || 0;
    if (inTok || outTok || totTok) any = true;
    input += inTok;
    cached += cachedTok;
    output += outTok;
    total += totTok;
  }
  if (!any) return {};
  return {
    input_tokens: input,
    ...(cached > 0 ? { cached_input_tokens: cached } : {}),
    output_tokens: output,
    total_tokens: total,
  };
}

function proposalLabelForIndex(index) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  if (index < letters.length) return `Proposal ${letters[index]}`;
  return `Proposal ${index + 1}`;
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function buildClaimMap(succeeded, clusters, { labelFor = (model) => model, proposalFor = (_model) => '', dominantStance = '' } = {}) {
  const keepClaims = [];
  const challengeClaims = [];
  const shiftClaims = [];
  const exploreClaims = [];
  const seenNormalized = [];

  const isDuplicateClaim = (text) => {
    const tokens = tokenizeForOverlap(text);
    if (!tokens.size) return true;
    for (const prev of seenNormalized) {
      if (jaccardSimilarity(prev, tokens) >= 0.6) return true;
    }
    seenNormalized.push(tokens);
    return false;
  };

  // 1. KEEP: corroborated claims supported by >= 2 models.
  for (const cluster of clusters) {
    if (cluster.models.length < 2) continue;
    if (isDuplicateClaim(cluster.text)) continue;
    const supporters = cluster.models.map((m) => labelFor(m));
    const proposals = dedupeStrings(cluster.models.map((m) => proposalFor(m)).filter(Boolean));
    keepClaims.push({
      tag: 'keep',
      claim: cluster.text,
      supporters,
      challengers: [],
      proposals,
    });
  }

  // 2. CHALLENGE: explicit risks, challenged assumptions, failure modes, and blind spots.
  const challengeBucket = [];
  for (const resp of succeeded) {
    const op = resp.opinion || {};
    const items = [
      ...(op.challenged_assumptions || []),
      ...(op.failure_modes || []),
      ...(op.blind_spots || []),
      ...(op.risks || []),
    ];
    for (const text of items) {
      const clean = String(text || '').trim();
      if (clean.length < 8) continue;
      challengeBucket.push({ text: clean, model: resp.model });
    }
  }
  const challengeClusters = [];
  for (const item of challengeBucket) {
    const tokens = tokenizeForOverlap(item.text);
    if (!tokens.size) continue;
    let matched = null;
    for (const group of challengeClusters) {
      if (jaccardSimilarity(group.tokens, tokens) >= 0.45) { matched = group; break; }
    }
    if (matched) {
      if (!matched.models.includes(item.model)) matched.models.push(item.model);
      if (item.text.length > matched.text.length) matched.text = item.text;
    } else {
      challengeClusters.push({ text: item.text, tokens, models: [item.model] });
    }
  }
  for (const group of challengeClusters.sort((a, b) => b.models.length - a.models.length)) {
    // If a challenge directly targets an existing KEEP claim, attach non-supporter challengers only.
    const existingKeep = keepClaims.find((c) => jaccardSimilarity(tokenizeForOverlap(c.claim), group.tokens) >= 0.4);
    if (existingKeep) {
      for (const m of group.models) {
        const lbl = labelFor(m);
        if (!existingKeep.supporters.includes(lbl) && !existingKeep.challengers.includes(lbl)) {
          existingKeep.challengers.push(lbl);
        }
      }
    }
    if (isDuplicateClaim(group.text)) continue;
    challengeClaims.push({
      tag: 'challenge',
      claim: group.text,
      supporters: [],
      challengers: group.models.map((m) => labelFor(m)),
      proposals: dedupeStrings(group.models.map((m) => proposalFor(m)).filter(Boolean)),
    });
  }

  // 3. SHIFT: minority/divergent stance recommendations that would change the decision.
  const stanceCounts = new Map();
  const stanceWeights = new Map();
  for (const resp of succeeded) {
    const st = resp.opinion?.stance || 'neutral';
    stanceCounts.set(st, (stanceCounts.get(st) || 0) + 1);
    stanceWeights.set(st, (stanceWeights.get(st) || 0) + (resp.opinion?.confidence_score ?? 0.6));
  }
  if (stanceCounts.size > 1) {
    const dominant = dominantStance
      || [...stanceCounts.entries()].sort((a, b) => b[1] - a[1] || (stanceWeights.get(b[0]) || 0) - (stanceWeights.get(a[0]) || 0))[0]?.[0];
    for (const resp of succeeded) {
      const st = resp.opinion?.stance || 'neutral';
      if (st === dominant) continue;
      const rec = String(resp.opinion?.recommendation || '').trim();
      const shiftText = rec ? `[${st}] ${rec}` : `Divergent stance '${st}' against dominant '${dominant}'.`;
      if (isDuplicateClaim(shiftText)) continue;
      shiftClaims.push({
        tag: 'shift',
        claim: shiftText,
        supporters: [labelFor(resp.model)],
        challengers: succeeded
          .filter((other) => (other.opinion?.stance || 'neutral') === dominant)
          .map((other) => labelFor(other.model)),
        proposals: [proposalFor(resp.model)].filter(Boolean),
      });
    }
  }

  // 4. EXPLORE: unique single-model key points worth investigating further.
  for (const cluster of clusters) {
    if (cluster.models.length !== 1) continue;
    if (isDuplicateClaim(cluster.text)) continue;
    const model = cluster.models[0];
    exploreClaims.push({
      tag: 'explore',
      claim: cluster.text,
      supporters: [labelFor(model)],
      challengers: [],
      proposals: [proposalFor(model)].filter(Boolean),
    });
  }

  // Reserve capacity for decision-changing SHIFT claims before capping total rows at 16.
  const maxTotal = 16;
  const reservedShift = shiftClaims.slice(0, Math.min(4, shiftClaims.length));
  const remaining = maxTotal - reservedShift.length;
  const keptAndChallenged = [
    ...keepClaims.slice(0, Math.min(6, keepClaims.length)),
    ...challengeClaims.slice(0, Math.min(6, challengeClaims.length)),
  ];
  const restPool = [
    ...keepClaims.slice(6),
    ...challengeClaims.slice(6),
    ...exploreClaims,
  ];
  const body = [...keptAndChallenged, ...restPool].slice(0, Math.max(0, remaining));
  const tagOrder = { keep: 0, challenge: 1, shift: 2, explore: 3 };
  return [...body, ...reservedShift].sort((a, b) => (tagOrder[a.tag] ?? 9) - (tagOrder[b.tag] ?? 9));
}

export function synthesizeConsensus({
  mode = 'consensus',
  goal = '',
  responses = [],
  skipped = [],
  warnings = [],
  blindReview = false,
} = /** @type {Record<string, any>} */ ({})) {
  const cleanMode = normalizeConsultMode(mode);
  const blind = Boolean(blindReview);
  const succeeded = responses.filter((r) => r.status === 'succeeded');
  const failed = responses.filter((r) => r.status === 'failed');
  const totalRequested = responses.length + skipped.length;
  const degraded = failed.length > 0 || skipped.length > 0;

  const proposalLabels = {};
  const modelToProposal = new Map();
  // Assign deterministic blind labels; permute order by SHA-256(goal + model) when blind=true to avoid positional unmasking.
  const allParticipantModels = dedupeStrings([
    ...succeeded.map((r) => r.model),
    ...failed.map((r) => r.model),
    ...skipped.map((s) => s.model),
  ]);
  const orderedForLabels = blind
    ? [...allParticipantModels].sort((a, b) => {
        const ha = createHash('sha256').update(`${goal || ''}\0${a}`).digest('hex');
        const hb = createHash('sha256').update(`${goal || ''}\0${b}`).digest('hex');
        return ha.localeCompare(hb);
      })
    : allParticipantModels;
  orderedForLabels.forEach((model, idx) => {
    const label = proposalLabelForIndex(idx);
    proposalLabels[label] = model;
    modelToProposal.set(model, label);
  });
  const displayName = (model) => (blind ? (modelToProposal.get(model) || model) : model);
  const proposalFor = (model) => modelToProposal.get(model) || '';

  const degradationParts = [];
  if (skipped.length > 0) {
    degradationParts.push(`skipped ${skipped.length} model(s) due to open circuit breaker (${skipped.map((s) => `${displayName(s.model)}: ${s.remaining_cooldown_sec}s cooldown`).join(', ')})`);
  }
  if (failed.length > 0) {
    degradationParts.push(`${failed.length} model(s) failed (${failed.map((f) => `${displayName(f.model)}: ${f.error}`).join('; ')})`);
  }
  const degradationNotice = degraded
    ? `Partial ${cleanMode} (${succeeded.length}/${totalRequested} models succeeded): ${degradationParts.join('; ')}.`
    : null;

  const stanceDistribution = { support: 0, oppose: 0, conditional: 0, neutral: 0 };
  const stanceWeights = { support: 0, oppose: 0, conditional: 0, neutral: 0 };
  for (const resp of succeeded) {
    const st = resp.opinion?.stance || 'neutral';
    stanceDistribution[st] = (stanceDistribution[st] || 0) + 1;
    stanceWeights[st] = (stanceWeights[st] || 0) + (resp.opinion?.confidence_score ?? 0.6);
  }

  const nonZeroStances = Object.entries(stanceDistribution)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || stanceWeights[b[0]] - stanceWeights[a[0]]);

  let agreementLevel = 'single_model';
  if (succeeded.length >= 2) {
    const topCount = nonZeroStances[0]?.[1] || 0;
    if (nonZeroStances.length === 1) agreementLevel = 'unanimous';
    else if (topCount > succeeded.length / 2) agreementLevel = 'majority';
    else agreementLevel = 'split';
  }

  const dominantStance = nonZeroStances[0]?.[0] || 'neutral';
  const clusters = clusterPointsAcrossModels(succeeded);
  const claimMap = buildClaimMap(succeeded, clusters, { labelFor: displayName, proposalFor, dominantStance });
  const agreements = [];
  const disagreements = [];

  if (succeeded.length >= 2 && nonZeroStances.length === 1) {
    agreements.push(`All ${succeeded.length} models share stance '${nonZeroStances[0][0]}'.`);
  }
  for (const cluster of clusters) {
    if (cluster.models.length >= 2) {
      agreements.push(`${cluster.text} (${cluster.models.map(displayName).join(', ')})`);
    }
  }

  if (nonZeroStances.length > 1) {
    const splitSummary = nonZeroStances
      .map(([st, count]) => {
        const who = succeeded.filter((r) => (r.opinion?.stance || 'neutral') === st).map((r) => displayName(r.model)).join(', ');
        return `${st} (${count}: ${who})`;
      })
      .join(' vs ');
    disagreements.push(`Model stances diverged: ${splitSummary}.`);
  }
  for (const cluster of clusters) {
    if (succeeded.length >= 2 && cluster.models.length === 1) {
      disagreements.push(`Unique to ${displayName(cluster.models[0])}: ${cluster.text}`);
    }
  }

  const sortedByConfidence = [...succeeded].sort(
    (a, b) => (b.opinion?.confidence_score ?? 0) - (a.opinion?.confidence_score ?? 0),
  );
  const anchor = sortedByConfidence.find((r) => r.opinion?.stance === dominantStance) || sortedByConfidence[0];

  let recommendedVerdict = '';
  if (!succeeded.length) {
    recommendedVerdict = 'No models returned a valid response.';
  } else if (succeeded.length === 1) {
    recommendedVerdict = `${anchor.opinion?.recommendation || anchor.text.slice(0, 240)} (single-model ${cleanMode} from ${displayName(anchor.model)}, stance=${anchor.opinion?.stance}, confidence=${anchor.opinion?.confidence_label}).`;
  } else if (agreementLevel === 'unanimous') {
    recommendedVerdict = `Unanimous ${dominantStance} (${succeeded.length}/${succeeded.length} models): ${anchor.opinion?.recommendation || agreements[0] || ''}`.trim();
  } else if (agreementLevel === 'majority') {
    recommendedVerdict = `Majority ${dominantStance} (${nonZeroStances[0][1]}/${succeeded.length} models): ${anchor.opinion?.recommendation || ''}`.trim();
  } else {
    recommendedVerdict = `Split decision across ${succeeded.length} models (no majority). Highest-confidence view (${displayName(anchor.model)}, ${anchor.opinion?.stance}, ${anchor.opinion?.confidence_label}): ${anchor.opinion?.recommendation || ''}`.trim();
  }

  const codeReview = cleanMode === 'codereview' ? aggregateCodeReviewFindings(succeeded) : null;
  const challengeSummary = cleanMode === 'challenge'
    ? {
        challenged_assumptions: dedupeStrings(succeeded.flatMap((r) => r.opinion?.challenged_assumptions || [])),
        failure_modes: dedupeStrings(succeeded.flatMap((r) => r.opinion?.failure_modes || [])),
        blind_spots: dedupeStrings(succeeded.flatMap((r) => r.opinion?.blind_spots || [])),
      }
    : null;

  const usageTotal = sumUsage(succeeded);
  const costUsd = roundUsd(succeeded.reduce((acc, r) => acc + (Number(r.cost_usd) || 0), 0));

  const md = [];
  const headingLabel = cleanMode === 'consensus'
    ? 'Multi-Model Consensus Synthesis'
    : cleanMode === 'challenge'
      ? 'Adversarial Challenge Review'
      : cleanMode === 'codereview'
        ? 'Multi-Model Code Review Audit'
        : 'Consultation Result';

  md.push(`## ${headingLabel}`);
  if (goal) md.push(`**Goal:** ${goal}`);
  md.push(`**Agreement:** \`${agreementLevel}\` (${succeeded.length}/${totalRequested} succeeded${costUsd > 0 ? `, est. $${costUsd.toFixed(6)}` : ''})`);
  if (degradationNotice) {
    md.push(`> **Degradation Notice:** ${degradationNotice}`);
  }
  md.push(`### Recommended Verdict\n${recommendedVerdict}`);

  if (claimMap.length) {
    const rows = [
      '### Claim Map',
      '| Tag | Claim | Supporters | Challengers |',
      '| :--- | :--- | :--- | :--- |',
      ...claimMap.map((entry) => `| \`${entry.tag.toUpperCase()}\` | ${escapeMdCell(entry.claim)} | ${escapeMdCell(entry.supporters.join(', ') || '-')} | ${escapeMdCell(entry.challengers.join(', ') || '-')} |`),
    ];
    md.push(rows.join('\n'));
  }

  if (agreements.length) {
    md.push(`### Agreements\n${agreements.slice(0, 8).map((item) => `- ${item}`).join('\n')}`);
  }
  if (disagreements.length) {
    md.push(`### Disagreements & Unique Perspectives\n${disagreements.slice(0, 8).map((item) => `- ${item}`).join('\n')}`);
  }

  if (codeReview) {
    const sc = codeReview.severity_counts;
    md.push(`### Code Review Findings (Critical: ${sc.critical}, High: ${sc.high}, Medium: ${sc.medium}, Low: ${sc.low})`);
    if (codeReview.findings.length) {
      md.push('| Severity | Category | Location | Corroborated By | Summary |');
      md.push('| :--- | :--- | :--- | :--- | :--- |');
      for (const f of codeReview.findings) {
        const safeSummary = f.summary.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
        md.push(`| ${f.severity.toUpperCase()} | ${f.category} | ${f.location || '-'} | ${f.corroborated_by.map(displayName).join(', ')} | ${safeSummary} |`);
      }
    } else {
      md.push('_No structured severity findings reported._');
    }
  }

  if (challengeSummary && (challengeSummary.challenged_assumptions.length || challengeSummary.failure_modes.length || challengeSummary.blind_spots.length)) {
    md.push('### Stress-Test Breakdown');
    if (challengeSummary.challenged_assumptions.length) {
      md.push(`**Challenged Assumptions:**\n${challengeSummary.challenged_assumptions.map((x) => `- ${x}`).join('\n')}`);
    }
    if (challengeSummary.failure_modes.length) {
      md.push(`**Edge Cases & Failure Modes:**\n${challengeSummary.failure_modes.map((x) => `- ${x}`).join('\n')}`);
    }
    if (challengeSummary.blind_spots.length) {
      md.push(`**Blind Spots & Counterexamples:**\n${challengeSummary.blind_spots.map((x) => `- ${x}`).join('\n')}`);
    }
  }

  md.push(blind ? '### Individual Responses (Blind Review)' : '### Individual Model Responses');
  const displayResponses = blind
    ? [...responses].sort((a, b) => displayName(a.model).localeCompare(displayName(b.model)))
    : responses;
  for (const resp of displayResponses) {
    if (resp.status === 'succeeded') {
      const op = resp.opinion;
      md.push(`#### ${displayName(resp.model)} (${op.stance}, confidence=${op.confidence_label}${resp.elapsed_ms != null ? `, ${resp.elapsed_ms}ms` : ''})\n${resp.text}`);
    } else {
      md.push(`#### ${displayName(resp.model)} (FAILED)\nError: ${resp.error}`);
    }
  }
  for (const skip of skipped) {
    const msg = blind ? `Skipped because shared circuit breaker is open (${skip.remaining_cooldown_sec}s remaining).` : skip.message;
    md.push(`#### ${displayName(skip.model)} (SKIPPED — circuit breaker open)\n${msg}`);
  }
  if (blind && Object.keys(proposalLabels).length) {
    const revealRows = Object.entries(proposalLabels)
      .map(([label, model]) => `- **${label}**: \`${model}\``)
      .join('\n');
    md.push(`<details><summary>Blind Review Identity Key</summary>\n\n${revealRows}\n\n</details>`);
  }

  return {
    mode: cleanMode,
    total_requested: totalRequested,
    succeeded_count: succeeded.length,
    failed_count: failed.length,
    skipped_count: skipped.length,
    degraded,
    degradation_notice: degradationNotice,
    agreement_level: agreementLevel,
    stance_distribution: stanceDistribution,
    agreements,
    disagreements,
    claim_map: claimMap,
    proposal_labels: proposalLabels,
    blind_review: blind,
    recommended_verdict: recommendedVerdict,
    ...(codeReview ? { findings: codeReview.findings, severity_counts: codeReview.severity_counts } : {}),
    ...(challengeSummary ? { challenge_summary: challengeSummary } : {}),
    usage_total: usageTotal,
    cost_usd: costUsd,
    warnings: dedupeStrings([...(warnings || []), ...(degradationNotice ? [degradationNotice] : [])]),
    markdown: md.join('\n\n'),
  };
}

async function runWithBoundedConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(items.length || 1, Number(concurrency) || DEFAULT_CONSENSUS_CONCURRENCY));
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export async function runMultiModelConsultation({
  mode = 'consensus',
  goal = '',
  messages = [],
  models = [],
  baseInstructions = '',
  tier = '',
  caller,
  breaker = null,
  sessionsDir = null,
  concurrency = DEFAULT_CONSENSUS_CONCURRENCY,
  respectBreaker = true,
  pricingConfig = null,
  maxModels = DEFAULT_CONSENSUS_MAX_MODELS,
  blindReview = false,
  anonymous = false,
  signal = null,
} = /** @type {Record<string, any>} */ ({})) {
  const cleanMode = normalizeConsultMode(mode);
  if (typeof caller !== 'function') {
    throw new Error('runMultiModelConsultation requires a `caller` function.');
  }
  const cap = Number.isInteger(maxModels) && maxModels >= 1 ? maxModels : DEFAULT_CONSENSUS_MAX_MODELS;
  const deduped = dedupeStrings(models);
  const warnings = [];
  let requestedModels = deduped;
  if (requestedModels.length > cap) {
    warnings.push(`Truncated models list from ${requestedModels.length} to ${cap} for mode='${cleanMode}'.`);
    requestedModels = requestedModels.slice(0, cap);
  }
  if (!requestedModels.length) {
    throw new Error(`No models provided for consultation mode '${cleanMode}'.`);
  }

  const activeBreaker = breaker ?? (sessionsDir ? getSharedBreaker(sessionsDir) : null);
  const runnable = [];
  const skipped = [];

  for (const model of requestedModels) {
    const bKey = modelBreakerKey(model);
    if (respectBreaker && activeBreaker?.isOpen(bKey)) {
      const remainMs = activeBreaker.remainingCooldownMs(bKey);
      const remainSec = Math.max(1, Math.ceil(remainMs / 1000));
      const snap = activeBreaker.snapshot(bKey);
      const detail = snap?.lastError ? `: ${snap.lastError}` : '';
      skipped.push({
        model,
        status: 'skipped_breaker',
        reason: 'circuit_breaker_open',
        remaining_cooldown_sec: remainSec,
        last_error: snap?.lastError || null,
        message: `Model '${model}' skipped because shared circuit breaker is open (${remainSec}s remaining${detail}).`,
      });
      continue;
    }
    runnable.push(model);
  }

  if (!runnable.length) {
    const summary = skipped.map((s) => `${s.model} (${s.remaining_cooldown_sec}s)`).join(', ');
    throw new Error(`All requested models for mode='${cleanMode}' are in shared quota cooldown / open circuit breaker: ${summary}.`);
  }

  const promptConfig = buildModePromptConfig(cleanMode, { baseInstructions, tier });
  const modeMessages = augmentMessagesForMode(cleanMode, messages);
  const tStart = Date.now();

  const responses = await runWithBoundedConcurrency(runnable, concurrency, async (model) => {
    const bKey = modelBreakerKey(model);
    const t0 = Date.now();
    try {
      const reply = await caller({
        model,
        mode: cleanMode,
        messages: modeMessages,
        instructions: promptConfig.instructions,
        signal,
      });
      if (activeBreaker && activeBreaker.getState(bKey) !== 'closed') {
        activeBreaker.recordSuccess(bKey);
      }
      const text = typeof reply === 'string' ? reply : String(reply?.text || '');
      if (!text.trim()) {
        throw new Error(`Model '${model}' returned an empty response.`);
      }
      const servedModel = String((typeof reply === 'object' && reply?.servedModel) || model);
      const usage = normalizeUsage(typeof reply === 'object' ? (reply?.usage || {}) : {});
      const costUsd = estimateUsageCostUsd(usage, servedModel, pricingConfig);
      const opinion = parseModelOpinion(text, { mode: cleanMode, model: servedModel });
      return {
        model,
        served_model: servedModel,
        status: 'succeeded',
        text,
        opinion,
        usage,
        cost_usd: costUsd,
        elapsed_ms: Date.now() - t0,
        response_id: (typeof reply === 'object' && reply?.responseId) || '',
        warning: (typeof reply === 'object' && reply?.warning) || null,
      };
    } catch (err) {
      const quotaLimited = isQuotaLimitError(err);
      if (activeBreaker) {
        if (quotaLimited) activeBreaker.recordQuotaLimit(bKey, err);
        else activeBreaker.recordFailure(bKey, err);
      }
      return {
        model,
        served_model: model,
        status: 'failed',
        error: String(err?.message || err),
        quota_limited: quotaLimited,
        elapsed_ms: Date.now() - t0,
      };
    }
  });

  for (const resp of responses) {
    if (resp.warning) warnings.push(`${resp.model}: ${resp.warning}`);
  }

  const succeeded = responses.filter((r) => r.status === 'succeeded');
  if (!succeeded.length) {
    const errSummary = responses.map((r) => `${r.model}: ${r.error}`).join('; ');
    const skipSummary = skipped.length ? ` | skipped: ${skipped.map((s) => s.model).join(', ')}` : '';
    throw new Error(`All models failed for mode='${cleanMode}': ${errSummary}${skipSummary}`);
  }

  const synthesis = synthesizeConsensus({
    mode: cleanMode,
    goal,
    responses,
    skipped,
    warnings,
    blindReview: Boolean(blindReview || anonymous),
  });

  return {
    mode: cleanMode,
    models: requestedModels,
    attempted_models: runnable,
    succeeded_models: succeeded.map((r) => r.served_model || r.model),
    failed_models: responses.filter((r) => r.status === 'failed').map((r) => r.model),
    skipped,
    responses,
    synthesis,
    degraded: synthesis.degraded,
    degradation_notice: synthesis.degradation_notice,
    text: synthesis.markdown,
    usage: synthesis.usage_total,
    cost_usd: synthesis.cost_usd,
    elapsed_ms: Date.now() - tStart,
    warnings: synthesis.warnings,
  };
}
