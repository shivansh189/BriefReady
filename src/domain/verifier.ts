import {
  BriefExtraction,
  ClientQuestion,
  EvidenceStatus,
  PILLAR_KEYS,
  PILLAR_META,
  PillarKey,
} from "./schemas";
import { extractDesignTokens } from "./design-tokens";
import { LexicalMatch, scanAmbiguities } from "./scanner";

export interface TextSpan {
  start: number;
  end: number;
}

export interface VerifiedBriefItem {
  id: string;
  pillar: PillarKey;
  label: string;
  claim: string;
  status: EvidenceStatus;
  verbatimQuote: string | null;
  quoteSpan: TextSpan | null;
  riskNote: string | null;
  downgradedFromAi: boolean;
}

export interface ContradictionAlert {
  id: string;
  title: string;
  description: string;
  quoteA: string;
  spanA: TextSpan;
  quoteB: string;
  spanB: TextSpan;
}

export interface PillarScore {
  pillar: PillarKey;
  label: string;
  weight: number;
  earned: number;
  status: EvidenceStatus;
}

export interface DeliverableChecklistItem {
  id: string;
  pillar: PillarKey;
  title: string;
  status: "confirmed" | "blocked" | "done";
  blockerNote: string | null;
  sourceItemId: string | null;
  isCustom?: boolean;
  isTitleEdited?: boolean;
}

export interface CompiledBrief {
  projectTitle: string;
  summary: string;
  mode: "ai_verified" | "offline_deterministic";
  providerLabel: string;
  fallbackReason?: string;
  sourceText: string;
  items: VerifiedBriefItem[];
  checklist?: DeliverableChecklistItem[];
  lexicalMatches: LexicalMatch[];
  contradictions: ContradictionAlert[];
  questions: ClientQuestion[];
  readinessScore: number;
  pillars: PillarScore[];
  downgradedHallucinations: number;
}

export function buildDeliverablesChecklist(
  items: VerifiedBriefItem[]
): DeliverableChecklistItem[] {
  return items.map((item) => {
    const isResolved =
      item.status === "confirmed" || item.status === "user_confirmed";
    return {
      id: `chk-${item.id}`,
      pillar: item.pillar,
      title: isResolved
        ? `${item.label}: ${item.claim}`
        : item.status === "unclear"
          ? `${item.label}: ${item.claim}`
          : `${item.label}: To be confirmed`,
      status: isResolved ? "confirmed" : "blocked",
      blockerNote: isResolved
        ? null
        : item.riskNote ||
          "Unresolved requirement. Confirm with client before committing.",
      sourceItemId: item.id,
      isCustom: false,
    };
  });
}

function normalizeChar(ch: string): string {
  if (ch === "\u2018" || ch === "\u2019" || ch === "\u02BC") return "'";
  if (ch === "\u201C" || ch === "\u201D") return '"';
  if (ch === "\u2013" || ch === "\u2014") return "-";
  if (/\s/.test(ch)) return " ";
  return ch;
}

function normalizeWithMap(raw: string): {
  normalized: string;
  indexMap: number[];
} {
  let normalized = "";
  const indexMap: number[] = [];
  let prevWasSpace = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = normalizeChar(raw[i]);
    if (ch === " ") {
      if (!prevWasSpace && normalized.length > 0) {
        normalized += " ";
        indexMap.push(i);
      }
      prevWasSpace = true;
    } else {
      normalized += ch;
      indexMap.push(i);
      prevWasSpace = false;
    }
  }

  if (normalized.endsWith(" ")) {
    normalized = normalized.slice(0, -1);
    indexMap.pop();
  }

  return { normalized, indexMap };
}

export function findQuoteOffsets(
  sourceText: string,
  quote: string | null | undefined
): { start: number; end: number; matchedText: string } | null {
  if (!quote || !sourceText) return null;
  const trimmed = quote.trim();
  if (trimmed.length < 2) return null;

  const exactIdx = sourceText.indexOf(trimmed);
  if (exactIdx !== -1) {
    return {
      start: exactIdx,
      end: exactIdx + trimmed.length,
      matchedText: sourceText.slice(exactIdx, exactIdx + trimmed.length),
    };
  }

  const { normalized: normSource, indexMap } = normalizeWithMap(sourceText);
  const { normalized: normQuote } = normalizeWithMap(trimmed);
  if (normQuote.length < 2) return null;

  const normIdx = normSource.toLowerCase().indexOf(normQuote.toLowerCase());
  if (normIdx === -1) return null;

  const start = indexMap[normIdx];
  const lastNormPos = normIdx + normQuote.length - 1;
  const end = indexMap[lastNormPos] + 1;

  if (start === undefined || end === undefined || end <= start) return null;

  return {
    start,
    end,
    matchedText: sourceText.slice(start, end),
  };
}

interface ContradictionRule {
  id: string;
  title: string;
  description: string;
  patternA: RegExp;
  patternB: RegExp;
}

const CONTRADICTION_RULES: ContradictionRule[] = [
  {
    id: "contradiction-minimal-vs-complex",
    title: "Minimal Scope vs. Complex Architecture",
    description:
      "The message describes a small or minimal build alongside enterprise or multi-role capabilities.",
    patternA: /\b(?:1-page|one-page|single[- ]page|minimal|simple|basic|small website)\b/i,
    patternB: /\b(?:multi-vendor|marketplace|erp|full crm|real-?time tracking|role-based|native mobile apps?)\b/i,
  },
  {
    id: "contradiction-rush-vs-heavy",
    title: "Compressed Timeline vs. Multi-Module Build",
    description:
      "An urgent short-horizon deadline is paired with features that require multi-week engineering and QA.",
    patternA: /\b(?:by friday|tomorrow|this week|within 48 hours|2 days|3 days|asap|next week)\b/i,
    patternB: /\b(?:marketplace|multi-vendor|ios and android|payment gateway|admin panel|custom backend|integrations)\b/i,
  },
  {
    id: "contradiction-budget-vs-enterprise",
    title: "Constrained Budget vs. High-Effort Scope",
    description:
      "Budget constraints conflict with custom integrations or multi-platform deliverables.",
    patternA: /\b(?:tight budget|low budget|very cheap|under ₹?5,?000|under ₹?10,?000|under \$200|under \$300)\b/i,
    patternB: /\b(?:marketplace|multi-vendor|custom crm|ai chatbot|ios and android|real-?time)\b/i,
  },
];

export function detectContradictions(sourceText: string): ContradictionAlert[] {
  const alerts: ContradictionAlert[] = [];

  for (const rule of CONTRADICTION_RULES) {
    const matchA = rule.patternA.exec(sourceText);
    const matchB = rule.patternB.exec(sourceText);
    if (matchA && matchB) {
      alerts.push({
        id: rule.id,
        title: rule.title,
        description: rule.description,
        quoteA: matchA[0],
        spanA: { start: matchA.index, end: matchA.index + matchA[0].length },
        quoteB: matchB[0],
        spanB: { start: matchB.index, end: matchB.index + matchB[0].length },
      });
    }
  }

  return alerts;
}

export function computeReadinessScore(items: VerifiedBriefItem[]): {
  score: number;
  pillars: PillarScore[];
} {
  let total = 0;

  const pillars: PillarScore[] = PILLAR_KEYS.map((pillar) => {
    const meta = PILLAR_META[pillar];
    const pillarItems = items.filter((item) => item.pillar === pillar);

    if (pillarItems.length === 0) {
      return {
        pillar,
        label: meta.label,
        weight: meta.weight,
        earned: 0,
        status: "missing",
      };
    }

    let sum = 0;
    let hasConfirmed = false;
    let hasUserConfirmed = false;
    let hasUnclear = false;

    for (const item of pillarItems) {
      if (item.status === "confirmed") {
        sum += 1;
        hasConfirmed = true;
      } else if (item.status === "user_confirmed") {
        sum += 1;
        hasUserConfirmed = true;
      } else if (item.status === "unclear") {
        sum += 0.45;
        hasUnclear = true;
      }
    }

    const ratio = sum / pillarItems.length;
    const earned = Math.round(ratio * meta.weight);
    total += earned;

    let status: EvidenceStatus = "missing";
    if (ratio >= 0.99) {
      status = hasUserConfirmed && !hasConfirmed ? "user_confirmed" : "confirmed";
    } else if (hasConfirmed || hasUserConfirmed || hasUnclear) {
      status = "unclear";
    }

    return {
      pillar,
      label: meta.label,
      weight: meta.weight,
      earned,
      status,
    };
  });

  return {
    score: Math.min(100, Math.max(0, total)),
    pillars,
  };
}

const DEFAULT_PILLAR_QUESTIONS: Record<
  PillarKey,
  { priority: "P0" | "P1"; question: string; rationale: string }
> = {
  deliverables: {
    priority: "P0",
    question:
      "Which exact deliverables, pages, or screens are included in this initial phase?",
    rationale: "Defines concrete scope boundaries before estimating effort.",
  },
  features: {
    priority: "P0",
    question:
      "What specific user actions or third-party integrations are required at launch?",
    rationale: "Prevents hidden engineering complexity during implementation.",
  },
  content_ownership: {
    priority: "P1",
    question:
      "Will your team provide final copy, brand assets, photography, and domain/hosting access before kickoff?",
    rationale: "Clarifies asset readiness and prevents timeline stalls.",
  },
  exact_deadline: {
    priority: "P0",
    question:
      "What is the target calendar launch date, and are there fixed external milestones driving it?",
    rationale: "Replaces relative urgency with a verifiable delivery schedule.",
  },
  constraints: {
    priority: "P0",
    question:
      "What budget range and technical or compliance constraints should we design within?",
    rationale: "Aligns architecture choices with commercial limits.",
  },
  definition_of_done: {
    priority: "P1",
    question:
      "How many revision rounds and which acceptance criteria will confirm final sign-off?",
    rationale: "Establishes clear handover and completion criteria.",
  },
};

const DEFAULT_PILLAR_LABELS: Record<PillarKey, string> = {
  deliverables: "Primary Deliverables",
  features: "Core Functional Scope",
  content_ownership: "Content & Asset Ownership",
  exact_deadline: "Target Launch Date",
  constraints: "Budget & Technical Constraints",
  definition_of_done: "Acceptance & Revision Policy",
};

export function verifyAndCompileBrief(params: {
  sourceText: string;
  extraction: BriefExtraction;
  lexicalMatches?: LexicalMatch[];
  mode?: "ai_verified" | "offline_deterministic";
  providerLabel?: string;
  fallbackReason?: string;
}): CompiledBrief {
  const {
    sourceText,
    extraction,
    lexicalMatches = scanAmbiguities(sourceText),
    mode = "ai_verified",
    providerLabel = "Gemini Helium",
    fallbackReason,
  } = params;

  let downgradedHallucinations = 0;

  const verifiedItems: VerifiedBriefItem[] = extraction.items.map(
    (item, idx) => {
      if (item.status === "missing") {
        return {
          id: item.id || `item-${idx}`,
          pillar: item.pillar,
          label: item.label,
          claim: "To be confirmed",
          status: "missing",
          verbatimQuote: null,
          quoteSpan: null,
          riskNote:
            item.riskNote ||
            "Not specified in the client message. Confirm before quoting.",
          downgradedFromAi: false,
        };
      }

      const matched = findQuoteOffsets(sourceText, item.verbatimQuote);
      if (!matched) {
        downgradedHallucinations += 1;
        return {
          id: item.id || `item-${idx}`,
          pillar: item.pillar,
          label: item.label,
          claim: "To be confirmed",
          status: "missing",
          verbatimQuote: null,
          quoteSpan: null,
          riskNote:
            "Unverified claim removed by Stage 3 verifier (no verbatim receipt in source text).",
          downgradedFromAi: true,
        };
      }

      return {
        id: item.id || `item-${idx}`,
        pillar: item.pillar,
        label: item.label,
        claim: item.claim,
        status: item.status,
        verbatimQuote: matched.matchedText,
        quoteSpan: { start: matched.start, end: matched.end },
        riskNote: item.riskNote,
        downgradedFromAi: false,
      };
    }
  );

  // Guarantee all 6 pillars are represented
  for (const pillar of PILLAR_KEYS) {
    if (!verifiedItems.some((item) => item.pillar === pillar)) {
      verifiedItems.push({
        id: `missing-${pillar}`,
        pillar,
        label: DEFAULT_PILLAR_LABELS[pillar],
        claim: "To be confirmed",
        status: "missing",
        verbatimQuote: null,
        quoteSpan: null,
        riskNote: "Not mentioned in the client message.",
        downgradedFromAi: false,
      });
    }
  }

  const contradictions = detectContradictions(sourceText);
  const { score, pillars } = computeReadinessScore(verifiedItems);

  const questions: ClientQuestion[] = [...extraction.questions];
  for (const item of verifiedItems) {
    if (questions.length >= 7) break;
    if (
      (item.status === "missing" || item.status === "unclear") &&
      !questions.some((q) => q.pillar === item.pillar)
    ) {
      const fallbackQ = DEFAULT_PILLAR_QUESTIONS[item.pillar];
      questions.push({
        id: `q-${item.pillar}`,
        priority: fallbackQ.priority,
        pillar: item.pillar,
        question: fallbackQ.question,
        rationale: fallbackQ.rationale,
      });
    }
  }

  return {
    projectTitle: extraction.projectTitle || "Untitled Client Brief",
    summary:
      extraction.summary ||
      "Evidence-verified scope summary compiled from the client message.",
    mode,
    providerLabel,
    fallbackReason,
    sourceText,
    items: verifiedItems,
    checklist: buildDeliverablesChecklist(verifiedItems),
    lexicalMatches,
    contradictions,
    questions: questions.slice(0, 7),
    readinessScore: score,
    pillars,
    downgradedHallucinations,
  };
}

export function buildOfflineDeterministicBrief(
  sourceText: string,
  fallbackReason?: string,
  customRiskTerms: string[] = []
): CompiledBrief {
  const lexicalMatches = scanAmbiguities(sourceText, customRiskTerms);
  const items: VerifiedBriefItem[] = [];

  // 1. Deliverables (artifact, platform, explicit page/screen count directly modifying this deliverable)
  const deliverableMatch =
    /\b(?:\d+-page\s+)?(?:website|web app|mobile app|android app|ios app|landing page|e-?commerce store|marketplace|dashboard|portal|redesign|site)\b/i.exec(
      sourceText
    );
  const pageCountInfo = (() => {
    if (!deliverableMatch) return null;
    const matchStart = deliverableMatch.index;
    const matchEnd = matchStart + deliverableMatch[0].length;
    const clauseBeforeRaw = sourceText.slice(Math.max(0, matchStart - 32), matchStart);
    const clauseAfterRaw = sourceText.slice(matchEnd, Math.min(sourceText.length, matchEnd + 44));
    const clauseBefore = clauseBeforeRaw.split(/[.!?\n;:,]/).pop() ?? "";
    const clauseAfter = clauseAfterRaw.split(/[.!?\n;:,]/)[0] ?? "";
    const escapedDeliverable = deliverableMatch[0].replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    );
    const localClause = `${clauseBefore}${deliverableMatch[0]}${clauseAfter}`;

    const boundedMod =
      "(?:at\\s+least|at\\s+most|up\\s+to|minimum(?:\\s+of)?|min(?:\\s+of)?|max(?:imum)?(?:\\s+of)?|about|around|roughly|nearly|approx(?:imately)?)";
    const trailingBoundedMod =
      "(?:minimum|min|maximum|max|at\\s+least|at\\s+most|or\\s+more|or\\s+less|or\\s+fewer|approx(?:imately)?|roughly|plus)";
    const exactMod = "(?:exactly|just|only|a\\s+total\\s+of|total\\s+of)";
    const countExpr =
      "(\\d+(?:\\s*(?:-|to)\\s*\\d+|\\+)?\\s+(?:pages?|screens?|views?))";

    const hyphenatedCount = /(\d+-page)/i.exec(deliverableMatch[0]);
    if (hyphenatedCount) {
      const boundedBeforeHyphen = new RegExp(`\\b(${boundedMod})\\s+$`, "i").exec(
        clauseBefore
      );
      if (boundedBeforeHyphen) {
        return {
          text: `${boundedBeforeHyphen[1].trim()} ${hyphenatedCount[1].trim()}`,
          isExact: false,
        };
      }
      const boundedAfterHyphen = new RegExp(
        `^\\s+(${trailingBoundedMod})\\b`,
        "i"
      ).exec(clauseAfter);
      if (boundedAfterHyphen) {
        return {
          text: `${hyphenatedCount[1].trim()} ${boundedAfterHyphen[1].trim()}`,
          isExact: false,
        };
      }
    }

    const afterRe = new RegExp(
      `${escapedDeliverable}\\s+(?:with|of|having|including|featuring|containing)?\\s*(?:(${boundedMod})|(${exactMod}))?\\s*${countExpr}(?:\\s+(${trailingBoundedMod}))?\\b`,
      "i"
    );
    const afterMatch = afterRe.exec(localClause);
    if (afterMatch) {
      const bounded = afterMatch[1]?.trim();
      const count = afterMatch[3].trim();
      const trailing = afterMatch[4]?.trim();
      const isRangeOrPlus = /(?:-|\bto\b|\+)/i.test(count);
      const parts = [bounded, count, trailing].filter(Boolean);
      return {
        text: parts.join(" "),
        isExact: !bounded && !trailing && !isRangeOrPlus,
      };
    }
    const beforeRe = new RegExp(
      `\\b(?:(${boundedMod})|(${exactMod}))?\\s*${countExpr}\\s+${escapedDeliverable}(?:\\s+(${trailingBoundedMod}))?\\b`,
      "i"
    );
    const beforeMatch = beforeRe.exec(localClause);
    if (beforeMatch) {
      const bounded = beforeMatch[1]?.trim();
      const count = beforeMatch[3].trim();
      const trailing = beforeMatch[4]?.trim();
      const isRangeOrPlus = /(?:-|\bto\b|\+)/i.test(count);
      const parts = [bounded, count, trailing].filter(Boolean);
      return {
        text: parts.join(" "),
        isExact: !bounded && !trailing && !isRangeOrPlus,
      };
    }
    return null;
  })();
  const platformMatch = /\b(?:ios and android|android and ios|web and mobile|ios|android)\b/i.exec(
    sourceText
  );
  if (deliverableMatch) {
    const quote = deliverableMatch[0];
    const hasExactCount =
      (/\d+-page/i.test(quote) && !(pageCountInfo && !pageCountInfo.isExact)) ||
      Boolean(pageCountInfo?.isExact);
    const isSpecific = hasExactCount || Boolean(platformMatch);
    const hasElastic = lexicalMatches.some((m) => m.category === "elastic_scope");
    const isConfirmed =
      isSpecific && !hasElastic && !(pageCountInfo && !pageCountInfo.isExact);
    items.push({
      id: "det-deliverables",
      pillar: "deliverables",
      label: "Primary Deliverable",
      claim: pageCountInfo
        ? `Deliver ${quote.toLowerCase()} (${pageCountInfo.text} stated${platformMatch ? `, targeting ${platformMatch[0]}` : ""}).`
        : platformMatch
          ? `Deliver ${quote.toLowerCase()} targeting ${platformMatch[0]} (page/screen count unconfirmed).`
          : `Client requested a ${quote.toLowerCase()} (exact page and screen scope unconfirmed).`,
      status: isConfirmed ? "confirmed" : "unclear",
      verbatimQuote: quote,
      quoteSpan: {
        start: deliverableMatch.index,
        end: deliverableMatch.index + quote.length,
      },
      riskNote: isConfirmed
        ? null
        : pageCountInfo && !pageCountInfo.isExact
          ? `Bounded or approximate count ("${pageCountInfo.text}") stated. Confirm the exact page/screen count before quoting.`
          : "Deliverable type is stated, but exact page count, user roles, and edge states are not locked.",
      downgradedFromAi: false,
    });
  }

  // 1b. Design System, Color Palette & Typography Specifications
  const designTokens = extractDesignTokens(sourceText);
  if (
    designTokens.uniqueColors.length > 0 ||
    designTokens.uniqueFonts.length > 0 ||
    designTokens.uiComponents.length > 0
  ) {
    const firstColor = designTokens.colors[0];
    const firstFont = designTokens.fonts[0];
    const anchor = firstColor
      ? { text: firstColor.raw, start: firstColor.start, end: firstColor.end }
      : firstFont
        ? { text: firstFont.name, start: firstFont.start, end: firstFont.end }
        : (() => {
            const m = new RegExp(
              designTokens.uiComponents[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
              "i"
            ).exec(sourceText);
            return m
              ? { text: m[0], start: m.index, end: m.index + m[0].length }
              : null;
          })();

    if (anchor) {
      const parts: string[] = [];
      if (designTokens.uniqueColors.length > 0) {
        const preview = designTokens.uniqueColors.slice(0, 20).join(", ");
        parts.push(
          `${designTokens.uniqueColors.length} ${designTokens.uniqueColors.length === 1 ? "color" : "colors"} (${preview}${designTokens.uniqueColors.length > 20 ? ", ..." : ""})`
        );
      }
      if (designTokens.uniqueFonts.length > 0) {
        parts.push(`fonts (${designTokens.uniqueFonts.slice(0, 6).join(", ")})`);
      }
      if (designTokens.uiComponents.length > 0) {
        parts.push(
          `UI patterns (${designTokens.uiComponents.slice(0, 6).join(", ")})`
        );
      }
      const isCompleteSpec =
        designTokens.uniqueColors.length >= 2 &&
        designTokens.uniqueFonts.length >= 1;
      items.push({
        id: "det-design-specs",
        pillar: "deliverables",
        label: "Design System & Brand Specs",
        claim: `Client supplied explicit visual tokens: ${parts.join("; ")}.`,
        status: isCompleteSpec ? "confirmed" : "unclear",
        verbatimQuote: anchor.text,
        quoteSpan: {
          start: anchor.start,
          end: anchor.end,
        },
        riskNote: isCompleteSpec
          ? null
          : "Partial color, font, or UI component hints provided. Confirm complete design tokens and responsive breakpoints.",
        downgradedFromAi: false,
      });
    }
  }

  // 2. Features & Integrations (keep both distinct capabilities and named third-party tools)
  const seenTerms = new Set<string>();
  const featureMatches = lexicalMatches.filter((m) => {
    if (m.category !== "hidden_complexity") return false;
    const key = m.term.toLowerCase();
    if (seenTerms.has(key)) return false;
    seenTerms.add(key);
    return true;
  });
  const integrationMatches = Array.from(
    sourceText.matchAll(
      /\b(?:razorpay|stripe|paypal|whatsapp|figma|erp|crm|shopify|wordpress|firebase|supabase|google maps|twilio|slack|zapier|hubspot|mailchimp)\b/gi
    )
  );
  const uniqueIntegrations: Array<{ name: string; index: number }> = [];
  const seenIntegrations = new Set<string>();
  for (const m of integrationMatches) {
    const key = m[0].toLowerCase();
    if (!seenIntegrations.has(key) && m.index !== undefined) {
      seenIntegrations.add(key);
      uniqueIntegrations.push({ name: m[0], index: m.index });
    }
  }

  if (featureMatches.length > 0) {
    const first = featureMatches[0];
    const extraTerms = featureMatches
      .slice(1, 5)
      .map((m) => m.term)
      .join(", ");
    items.push({
      id: "det-features",
      pillar: "features",
      label: "Functional Capabilities",
      claim: extraTerms
        ? `Requests "${first.term}" alongside ${extraTerms} without technical acceptance specs.`
        : `Mentions "${first.term}" without technical specifications.`,
      status: "unclear",
      verbatimQuote: first.term,
      quoteSpan: { start: first.start, end: first.end },
      riskNote: first.riskReason,
      downgradedFromAi: false,
    });
  }

  if (uniqueIntegrations.length > 0) {
    const primary = uniqueIntegrations[0];
    const allNames = uniqueIntegrations.map((i) => i.name).join(", ");
    items.push({
      id: "det-features-int",
      pillar: "features",
      label: "Third-Party Integrations",
      claim:
        uniqueIntegrations.length > 1
          ? `References integrations: ${allNames} (API keys, webhooks, and sandbox scope unconfirmed).`
          : `Mentions ${primary.name} integration (API scope and account ownership unconfirmed).`,
      status: "unclear",
      verbatimQuote: primary.name,
      quoteSpan: {
        start: primary.index,
        end: primary.index + primary.name.length,
      },
      riskNote:
        "Third-party tools named without confirming sandbox credentials, billing account owner, or webhook error handling.",
      downgradedFromAi: false,
    });
  }

  // 3. Content & Asset Ownership
  const ownershipPhraseMatch =
    /\b(?:you handle [^.!?\n]+|we have (?:a |an )?(?:figma|assets?|design|brand) [^.!?\n]+|can share logos[^.!?\n]*|(?:client|our team|we)\s+(?:will\s+)?(?:provide|supply|share|send)s?\s+[^.!?\n]+)\b/i.exec(
      sourceText
    );
  const ownershipLex = lexicalMatches.find((m) => m.category === "ownership");
  if (ownershipPhraseMatch) {
    const isClientProvided =
      /figma|assets?|design|brand|logos|(?:client|our team|we)\s+(?:will\s+)?(?:provide|supply|share|send)s?/i.test(
        ownershipPhraseMatch[0]
      );
    items.push({
      id: "det-ownership",
      pillar: "content_ownership",
      label: "Content & Asset Ownership",
      claim: isClientProvided
        ? `Client references existing assets: "${ownershipPhraseMatch[0]}".`
        : `Client defers asset responsibility: "${ownershipPhraseMatch[0]}".`,
      status: isClientProvided ? "confirmed" : "unclear",
      verbatimQuote: ownershipPhraseMatch[0],
      quoteSpan: {
        start: ownershipPhraseMatch.index,
        end: ownershipPhraseMatch.index + ownershipPhraseMatch[0].length,
      },
      riskNote: isClientProvided
        ? null
        : "Copywriting and photography responsibility is pushed onto the studio without an explicit line item.",
      downgradedFromAi: false,
    });
  } else if (ownershipLex) {
    items.push({
      id: "det-ownership",
      pillar: "content_ownership",
      label: "Content & Asset Ownership",
      claim: `Unclear ownership phrasing: "${ownershipLex.term}".`,
      status: "unclear",
      verbatimQuote: ownershipLex.term,
      quoteSpan: { start: ownershipLex.start, end: ownershipLex.end },
      riskNote: ownershipLex.riskReason,
      downgradedFromAi: false,
    });
  }

  // 4. Constraints (Budget: scored multi-candidate extraction so UI example prices like
  //    "nightly rate (₹3,499 / night)" never override an actual "my budget is around 25000 rupees")
  const UNIT = "(?:k|K|lakh|lakhs|lac|lacs|cr|crore|crores|thousand|million|m)";
  const CUR_PREFIX = "(?:₹|\\$|€|£|rs\\.?|inr|usd|eur|gbp)";
  const CUR_SUFFIX =
    "(?:rupees|rupee|rs\\.?|inr|dollars|dollar|usd|euros|euro|eur|pounds|pound|gbp|\\/-)";
  const NUM = "\\d[\\d,]*(?:\\.\\d+)?";
  const RATE = "(?:\\s?(?:\\/\\s*(?:hr|hour|mo|month|wk|week|project)|per\\s+(?:hour|month|week)))?";

  const budgetPatterns = [
    new RegExp(
      `(?:${CUR_PREFIX}\\s?)?${NUM}\\s?${UNIT}?\\s*(?:-|to)\\s*(?:${CUR_PREFIX}\\s?)?${NUM}\\s?(?:${UNIT}\\s*)?(?:${CUR_SUFFIX})?${RATE}`,
      "gi"
    ),
    new RegExp(`${CUR_PREFIX}\\s?${NUM}(?:\\s?${UNIT})?${RATE}`, "gi"),
    new RegExp(`\\b${NUM}\\s?(?:${UNIT}\\s*)?${CUR_SUFFIX}${RATE}`, "gi"),
    new RegExp(`\\b${NUM}\\s?(?:lakh|lakhs|lac|lacs|cr|crore|crores|thousand)\\b${RATE}`, "gi"),
    new RegExp(
      `\\b(?:budget|price|cost|spend|cap|rate|fee|fees|charges?|retainer|pricing)(?:\\s+(?:is|around|roughly|approx(?:imately)?|of|under|max|up to))?\\s*[:=]?\\s*(?:${CUR_PREFIX}\\s?)?${NUM}(?:\\s?${UNIT})?(?:\\s?${CUR_SUFFIX})?${RATE}`,
      "gi"
    ),
  ];

  const rangeHasCurrencyOrUnit = (s: string) =>
    new RegExp(`${CUR_PREFIX}|${CUR_SUFFIX}|\\d\\s?${UNIT}\\b`, "i").test(s);

  interface BudgetCandidate {
    raw: string;
    index: number;
    length: number;
    score: number;
  }

  const budgetCandidates: BudgetCandidate[] = [];
  for (let i = 0; i < budgetPatterns.length; i++) {
    for (const m of sourceText.matchAll(budgetPatterns[i])) {
      if (m.index === undefined) continue;
      const raw = m[0].trim();
      if (i === 0 && !rangeHasCurrencyOrUnit(raw)) continue;

      const before = sourceText.slice(Math.max(0, m.index - 28), m.index);
      const after = sourceText.slice(
        m.index + m[0].length,
        Math.min(sourceText.length, m.index + m[0].length + 24)
      );

      let score = 1;
      if (i === 0) score += 2; // range
      if (/\b(?:budget|cost|spend|cap|quote|estimate|total\s+fee|rate|fee|fees|charges?|retainer|pricing)\b/i.test(before)) {
        score += 10;
      }
      if (/\b(?:budget|cost|spend|cap|quote|estimate|rate|fee|fees|charges?|retainer|pricing)\b/i.test(raw)) {
        score += 10;
      }
      if (/\b(?:nightly\s+rate|daily\s+rate|example|sample|listing|placeholder|unit\s+price)\b/i.test(before)) {
        score -= 12;
      }
      if (/^\s*\/\s*(?:night|day|item|unit|ticket|seat)\b/i.test(after)) {
        score -= 12;
      }
      budgetCandidates.push({
        raw,
        index: m.index,
        length: m[0].length,
        score,
      });
    }
  }

  budgetCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  const bestBudget = budgetCandidates[0];
  const budgetMatch = bestBudget
    ? ({ 0: bestBudget.raw, index: bestBudget.index } as unknown as RegExpExecArray)
    : null;

  if (budgetMatch && bestBudget) {
    const rawBudget = bestBudget.raw;
    const isLikelyUiExample = bestBudget.score <= 0;
    const prefixStart = Math.max(0, bestBudget.index - 20);
    const prefix = sourceText.slice(prefixStart, bestBudget.index);
    const isApprox =
      isLikelyUiExample ||
      /\b(?:around|roughly|approx(?:imately)?|maybe|about|up to|under|max)\s*$/i.test(
        prefix
      ) ||
      /\b(?:to|-)\b/i.test(rawBudget);
    items.push({
      id: "det-constraints",
      pillar: "constraints",
      label: isLikelyUiExample ? "Rate / Currency Mention" : "Stated Budget",
      claim: isLikelyUiExample
        ? `Rate/currency figure found: ${rawBudget} (may be an example or UI value)`
        : `Budget reference: ${rawBudget}`,
      status: isApprox ? "unclear" : "confirmed",
      verbatimQuote: rawBudget,
      quoteSpan: {
        start: bestBudget.index,
        end: bestBudget.index + bestBudget.length,
      },
      riskNote: isLikelyUiExample
        ? "Detected a currency/rate mention that appears inside UI or sample copy. Confirm the actual project budget before quoting."
        : isApprox
          ? "Budget is stated as an approximate figure or range without confirming tax, hosting, or hard cap."
          : null,
      downgradedFromAi: false,
    });
  }

  // 5. Exact Deadline & Relative Urgency (flag conflicting urgency even if a date is given)
  const exactDateMatch =
    /\b(?:\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+\d{4})?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/i.exec(
      sourceText
    );
  const urgencyMatch = lexicalMatches.find((m) => m.category === "urgency");
  if (exactDateMatch) {
    items.push({
      id: "det-deadline",
      pillar: "exact_deadline",
      label: "Target Calendar Date",
      claim: `Target date mentioned: ${exactDateMatch[0]}`,
      status: "confirmed",
      verbatimQuote: exactDateMatch[0],
      quoteSpan: {
        start: exactDateMatch.index,
        end: exactDateMatch.index + exactDateMatch[0].length,
      },
      riskNote: null,
      downgradedFromAi: false,
    });
  } else if (urgencyMatch) {
    items.push({
      id: "det-deadline-vague",
      pillar: "exact_deadline",
      label: "Target Launch Date",
      claim: `Relative timeline: "${urgencyMatch.term}" (no calendar date).`,
      status: "unclear",
      verbatimQuote: urgencyMatch.term,
      quoteSpan: { start: urgencyMatch.start, end: urgencyMatch.end },
      riskNote: urgencyMatch.riskReason,
      downgradedFromAi: false,
    });
  }

  // 6. Definition of Done (revisions / QA / sign-off / maintenance)
  const dodMatch =
    /\b(?:\d+\s+revisions?|revision rounds?|pass qa|sign-?off|acceptance|warranty|post-launch support|maintenance)\b/i.exec(
      sourceText
    );
  if (dodMatch) {
    items.push({
      id: "det-dod",
      pillar: "definition_of_done",
      label: "Acceptance & Revision Policy",
      claim: `Sign-off condition stated: "${dodMatch[0]}".`,
      status: "confirmed",
      verbatimQuote: dodMatch[0],
      quoteSpan: {
        start: dodMatch.index,
        end: dodMatch.index + dodMatch[0].length,
      },
      riskNote: null,
      downgradedFromAi: false,
    });
  }

  // Smarter title derived from company/domain context or primary deliverable
  const companyMatch =
    /\b(?:company is called|brand is|project is called|called)\s+([a-z0-9 &]{3,36}?)(?:\s+(?:we|and|that|,|\.|$))/i.exec(
      sourceText
    );
  const cleanCompany = companyMatch?.[1]?.trim();
  const baseDeliverable = deliverableMatch
    ? deliverableMatch[0].replace(/\b\w/g, (c) => c.toUpperCase())
    : "Scope Audit";
  const projectTitle = cleanCompany
    ? `${cleanCompany.replace(/\b\w/g, (c) => c.toUpperCase())} ${baseDeliverable} Brief`
    : deliverableMatch
      ? `${baseDeliverable} Brief`
      : "Client Scope Audit";

  // Context-aware questions: ONLY ask about pillars that are missing or unclear,
  // plus P0 contradiction alerts when conflicting constraints appear.
  const detectedContradictions = detectContradictions(sourceText);
  const tailoredQuestions: ClientQuestion[] = [];

  for (const c of detectedContradictions.slice(0, 2)) {
    tailoredQuestions.push({
      id: `q-${c.id}`,
      pillar: "constraints",
      priority: "P0",
      question: `Your message mentions both "${c.quoteA}" and "${c.quoteB}". Should we trim the Phase 1 scope to match the timeline/budget, or adjust the schedule and budget for the full scope?`,
      rationale: c.description,
    });
  }

  for (const pillar of PILLAR_KEYS) {
    const pillarItems = items.filter((i) => i.pillar === pillar);
    const hasConfirmedOnly =
      pillarItems.length > 0 &&
      pillarItems.every(
        (i) => i.status === "confirmed" || i.status === "user_confirmed"
      );

    // If the pillar is already fully confirmed (and no conflicting timeline phrases exist), skip asking
    if (
      hasConfirmedOnly &&
      !(pillar === "exact_deadline" && exactDateMatch && urgencyMatch)
    ) {
      continue;
    }

    const base = DEFAULT_PILLAR_QUESTIONS[pillar];
    if (pillar === "features" && uniqueIntegrations.length > 0) {
      const names = uniqueIntegrations.map((i) => i.name).join(" and ");
      tailoredQuestions.push({
        id: `q-${pillar}`,
        pillar,
        priority: "P0",
        question: `For ${names}, will you provide sandbox/live API credentials and cover any third-party transaction or messaging fees?`,
        rationale: `Named integration (${names}) lacks account ownership and scope boundaries.`,
      });
      continue;
    }
    if (pillar === "exact_deadline" && exactDateMatch && urgencyMatch) {
      tailoredQuestions.push({
        id: `q-${pillar}`,
        pillar,
        priority: "P0",
        question: `You mentioned both "${urgencyMatch.term}" and "${exactDateMatch[0]}". Which single calendar date is the hard launch deadline, and is it dependent on asset delivery?`,
        rationale: "Multiple timeline phrases appear in the message.",
      });
      continue;
    }
    if (pillar === "constraints" && budgetMatch) {
      tailoredQuestions.push({
        id: `q-${pillar}`,
        pillar,
        priority: "P0",
        question: `Does your stated budget of "${budgetMatch[0].trim()}" include taxes, hosting/domain costs, and third-party API fees?`,
        rationale: "Stated budget needs clear inclusions and cap confirmation before quoting.",
      });
      continue;
    }
    tailoredQuestions.push({
      id: `q-${pillar}`,
      pillar,
      ...base,
    });
  }

  const confirmedCount = items.filter((i) => i.status === "confirmed").length;
  const unclearCount = items.filter((i) => i.status === "unclear").length;
  const summary = `Parsed ${items.length} grounded scope items (${confirmedCount} confirmed, ${unclearCount} unclear) and flagged ${lexicalMatches.length} risk phrases across 6 pillars.`;

  const extraction: BriefExtraction = {
    projectTitle,
    summary,
    items: items.map((item) => ({
      id: item.id,
      pillar: item.pillar,
      label: item.label,
      claim: item.claim,
      status: item.status === "user_confirmed" ? "confirmed" : item.status,
      verbatimQuote: item.verbatimQuote,
      riskNote: item.riskNote,
    })),
    questions: tailoredQuestions,
  };

  return verifyAndCompileBrief({
    sourceText,
    extraction,
    lexicalMatches,
    mode: "offline_deterministic",
    providerLabel: "Deterministic Engine",
    fallbackReason,
  });
}

export function compileHybridBrief(params: {
  sourceText: string;
  extraction: BriefExtraction;
  lexicalMatches?: LexicalMatch[];
  providerLabel: string;
  customRiskTerms?: string[];
}): CompiledBrief {
  const {
    sourceText,
    extraction,
    customRiskTerms = [],
    lexicalMatches = scanAmbiguities(sourceText, customRiskTerms),
    providerLabel,
  } = params;

  const aiCompiled = verifyAndCompileBrief({
    sourceText,
    extraction,
    lexicalMatches,
    mode: "ai_verified",
    providerLabel: `${providerLabel} + Deterministic Verifier`,
  });

  const detBaseline = buildOfflineDeterministicBrief(
    sourceText,
    undefined,
    customRiskTerms
  );

  const mergedItems: VerifiedBriefItem[] = [...aiCompiled.items];
  let recoveredByDeterministic = 0;

  // Cross-check each pillar: if AI omitted a pillar or left it missing (and did not
  // fabricate a quote that was intentionally downgraded), recover grounded deterministic evidence.
  for (const detItem of detBaseline.items) {
    if (detItem.status !== "confirmed" && detItem.status !== "unclear") {
      continue;
    }

    const aiIdx = mergedItems.findIndex((i) => i.pillar === detItem.pillar);
    if (aiIdx === -1) {
      mergedItems.push(detItem);
      recoveredByDeterministic += 1;
      continue;
    }

    const aiItem = mergedItems[aiIdx];
    if (aiItem.status === "missing" && !aiItem.downgradedFromAi) {
      mergedItems[aiIdx] = detItem;
      recoveredByDeterministic += 1;
      continue;
    }

    // Never drop named third-party integrations even if AI summarized capabilities generally
    if (
      detItem.id === "det-features-int" &&
      detItem.verbatimQuote &&
      !mergedItems.some(
        (i) =>
          i.pillar === "features" &&
          (i.claim.toLowerCase().includes(detItem.verbatimQuote!.toLowerCase()) ||
            (i.verbatimQuote ?? "")
              .toLowerCase()
              .includes(detItem.verbatimQuote!.toLowerCase()))
      )
    ) {
      mergedItems.push(detItem);
      recoveredByDeterministic += 1;
    }
  }

  const { score, pillars } = computeReadinessScore(mergedItems);

  // Always preserve deterministic contradiction-resolution P0 questions at the front
  // independently of whether the AI already asked a generic constraints question.
  const contradictionQuestions = detBaseline.questions.filter((dq) =>
    dq.id.startsWith("q-contradiction-")
  );
  const questions: ClientQuestion[] = [
    ...contradictionQuestions,
    ...aiCompiled.questions.filter(
      (aq) => !contradictionQuestions.some((cq) => cq.id === aq.id)
    ),
  ];
  for (const dq of detBaseline.questions) {
    if (questions.length >= 7) break;
    if (dq.id.startsWith("q-contradiction-")) continue;
    const item = mergedItems.find((i) => i.pillar === dq.pillar);
    if (
      item &&
      (item.status === "missing" || item.status === "unclear") &&
      !questions.some(
        (q) => q.pillar === dq.pillar && !q.id.startsWith("q-contradiction-")
      )
    ) {
      questions.push(dq);
    }
  }

  const summarySuffix =
    recoveredByDeterministic > 0
      ? ` Cross-checked with ${recoveredByDeterministic} additional deterministic ${
          recoveredByDeterministic === 1 ? "receipt" : "receipts"
        }.`
      : "";

  return {
    ...aiCompiled,
    summary: `${aiCompiled.summary}${summarySuffix}`,
    items: mergedItems,
    checklist: buildDeliverablesChecklist(mergedItems),
    lexicalMatches,
    questions: questions.slice(0, 7),
    readinessScore: score,
    pillars,
  };
}

export function applyManualOverride(
  brief: CompiledBrief,
  itemId: string,
  newClaim: string
): CompiledBrief {
  const trimmed = newClaim.trim();
  const updatedItems: VerifiedBriefItem[] = brief.items.map((item) => {
    if (item.id !== itemId) return item;
    if (!trimmed || trimmed.toLowerCase() === "to be confirmed") {
      return {
        ...item,
        claim: "To be confirmed",
        status: "missing",
        quoteSpan: null,
        verbatimQuote: null,
        riskNote: "Reset to To be confirmed. Confirm with client before quoting.",
      };
    }
    return {
      ...item,
      claim: trimmed,
      status: "user_confirmed",
      riskNote: "Confirmed manually by user override.",
    };
  });

  const { score, pillars } = computeReadinessScore(updatedItems);
  const existingChecklist =
    brief.checklist ?? buildDeliverablesChecklist(brief.items);
  const previousItem = brief.items.find((i) => i.id === itemId);
  const updatedItem = updatedItems.find((i) => i.id === itemId);
  const updatedChecklist: DeliverableChecklistItem[] = existingChecklist.map(
    (chk) => {
      if (chk.sourceItemId !== itemId || !updatedItem) return chk;
      const isResolved =
        updatedItem.status === "confirmed" ||
        updatedItem.status === "user_confirmed";

      // Detect legacy user-edited titles when isTitleEdited flag is absent (undefined)
      const prevGeneratedTitles = previousItem
        ? new Set([
            `${previousItem.label}: ${previousItem.claim}`,
            `${previousItem.label}: To be confirmed`,
          ])
        : new Set<string>();
      const wasEditedTitle =
        chk.isTitleEdited === true ||
        (chk.isTitleEdited === undefined &&
          previousItem !== undefined &&
          !prevGeneratedTitles.has(chk.title));

      return {
        ...chk,
        title: wasEditedTitle
          ? chk.title
          : isResolved
            ? `${updatedItem.label}: ${updatedItem.claim}`
            : `${updatedItem.label}: To be confirmed`,
        isTitleEdited: wasEditedTitle ? true : chk.isTitleEdited,
        status:
          chk.status === "done" && isResolved
            ? "done"
            : isResolved
              ? "confirmed"
              : "blocked",
        blockerNote: isResolved
          ? null
          : updatedItem.riskNote || "Confirm with client before committing.",
      };
    }
  );

  return {
    ...brief,
    items: updatedItems,
    checklist: updatedChecklist,
    readinessScore: score,
    pillars,
  };
}

export function updateBriefMetadata(
  brief: CompiledBrief,
  updates: { projectTitle?: string; summary?: string }
): CompiledBrief {
  return {
    ...brief,
    projectTitle:
      updates.projectTitle !== undefined && updates.projectTitle.trim()
        ? updates.projectTitle.trim()
        : brief.projectTitle,
    summary:
      updates.summary !== undefined && updates.summary.trim()
        ? updates.summary.trim()
        : brief.summary,
  };
}

export function updateClientQuestion(
  brief: CompiledBrief,
  questionId: string,
  updates: { question?: string; priority?: "P0" | "P1" }
): CompiledBrief {
  return {
    ...brief,
    questions: brief.questions.map((q) => {
      if (q.id !== questionId) return q;
      const nextText =
        updates.question !== undefined && updates.question.trim()
          ? updates.question.trim()
          : q.question;
      return {
        ...q,
        question: nextText,
        priority: updates.priority ?? q.priority,
      };
    }),
  };
}

export function toggleChecklistItemDone(
  brief: CompiledBrief,
  checklistId: string
): CompiledBrief {
  const current = brief.checklist ?? buildDeliverablesChecklist(brief.items);
  let changed = false;
  const nextChecklist: DeliverableChecklistItem[] = current.map((chk) => {
    if (chk.id !== checklistId) return chk;
    const source = chk.sourceItemId
      ? brief.items.find((i) => i.id === chk.sourceItemId)
      : null;
    const isResolved =
      !source ||
      source.status === "confirmed" ||
      source.status === "user_confirmed";

    // Always allow unchecking an existing done item (resetting to blocked if source is unresolved)
    if (chk.status === "done") {
      changed = true;
      return { ...chk, status: isResolved ? "confirmed" : "blocked" };
    }

    // Prevent blocked / unresolved items from transitioning to done
    if (chk.status === "blocked" || !isResolved) {
      return chk;
    }

    changed = true;
    return { ...chk, status: "done" };
  });
  return changed ? { ...brief, checklist: nextChecklist } : brief;
}

export function addCustomChecklistItem(
  brief: CompiledBrief,
  title: string,
  pillar: PillarKey = "deliverables"
): CompiledBrief {
  const trimmed = title.trim();
  if (!trimmed) return brief;
  const current = brief.checklist ?? buildDeliverablesChecklist(brief.items);
  return {
    ...brief,
    checklist: [
      ...current,
      {
        id: `chk-custom-${Date.now()}-${current.length}`,
        pillar,
        title: trimmed,
        status: "confirmed",
        blockerNote: null,
        sourceItemId: null,
        isCustom: true,
      },
    ],
  };
}

export function updateChecklistItemTitle(
  brief: CompiledBrief,
  checklistId: string,
  title: string
): CompiledBrief {
  const trimmed = title.trim();
  if (!trimmed) return brief;
  const current = brief.checklist ?? buildDeliverablesChecklist(brief.items);
  return {
    ...brief,
    checklist: current.map((chk) =>
      chk.id === checklistId
        ? { ...chk, title: trimmed, isTitleEdited: true }
        : chk
    ),
  };
}

export function removeCustomChecklistItem(
  brief: CompiledBrief,
  checklistId: string
): CompiledBrief {
  const current = brief.checklist ?? buildDeliverablesChecklist(brief.items);
  return {
    ...brief,
    checklist: current.filter(
      (chk) => !(chk.id === checklistId && chk.isCustom)
    ),
  };
}
