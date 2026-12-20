import { maskPii } from "./pii";
import { PILLAR_KEYS, type PillarKey } from "./schemas";
import {
  buildDeliverablesChecklist,
  findQuoteOffsets,
  type CompiledBrief,
  type ContradictionAlert,
  type DeliverableChecklistItem,
} from "./verifier";

const SHARE_PREFIX = "#brief=";
const IMPORT_PREFIX = "#import=";
const MAX_SHARED_SOURCE_LEN = 6000;
const VALID_PILLAR_SET = new Set<string>(PILLAR_KEYS);
const VALID_CHECKLIST_STATUS = new Set<string>(["confirmed", "blocked", "done"]);

export interface ShareSnapshot {
  version: 1;
  projectTitle: string;
  summary: string;
  readinessScore: number;
  providerLabel: string;
  sourceText: string;
  items: CompiledBrief["items"];
  checklist?: CompiledBrief["checklist"];
  contradictions: CompiledBrief["contradictions"];
  questions: CompiledBrief["questions"];
  pillars: CompiledBrief["pillars"];
  lexicalMatches: CompiledBrief["lexicalMatches"];
  downgradedHallucinations: number;
}

function reanchorContradictions(
  contradictions: ContradictionAlert[],
  sharedSourceText: string
): ContradictionAlert[] {
  return contradictions.map((c) => {
    const matchA = findQuoteOffsets(sharedSourceText, c.quoteA);
    const matchB = findQuoteOffsets(sharedSourceText, c.quoteB);
    return {
      ...c,
      spanA: matchA ? { start: matchA.start, end: matchA.end } : { start: 0, end: 0 },
      spanB: matchB ? { start: matchB.start, end: matchB.end } : { start: 0, end: 0 },
    };
  });
}

function sanitizeChecklistEntries(
  rawChecklist: unknown,
  fallbackItems: CompiledBrief["items"]
): DeliverableChecklistItem[] {
  if (!Array.isArray(rawChecklist)) {
    return buildDeliverablesChecklist(fallbackItems);
  }

  const valid: DeliverableChecklistItem[] = [];
  for (const entry of rawChecklist) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      !rec.id.trim() ||
      typeof rec.title !== "string" ||
      !rec.title.trim() ||
      typeof rec.pillar !== "string" ||
      !VALID_PILLAR_SET.has(rec.pillar) ||
      typeof rec.status !== "string" ||
      !VALID_CHECKLIST_STATUS.has(rec.status)
    ) {
      continue;
    }

    valid.push({
      id: rec.id,
      pillar: rec.pillar as PillarKey,
      title: rec.title,
      status: rec.status as DeliverableChecklistItem["status"],
      blockerNote: typeof rec.blockerNote === "string" ? rec.blockerNote : null,
      sourceItemId:
        typeof rec.sourceItemId === "string" ? rec.sourceItemId : null,
      isCustom: typeof rec.isCustom === "boolean" ? rec.isCustom : false,
      isTitleEdited:
        typeof rec.isTitleEdited === "boolean" ? rec.isTitleEdited : false,
    });
  }

  return valid.length > 0 ? valid : buildDeliverablesChecklist(fallbackItems);
}

/**
 * Masks sensitive client PII across every serialized field before encoding a
 * zero-server #brief= Proof Link so emails, phone numbers, and street addresses
 * are never leaked in a shared URL.
 */
export function scrubBriefForSharing(
  brief: CompiledBrief,
  allowlist?: ReadonlySet<string> | string[]
): CompiledBrief {
  const scrubbedSource = maskPii(brief.sourceText, allowlist);
  const sharedSourceText = scrubbedSource.maskedText.slice(
    0,
    MAX_SHARED_SOURCE_LEN
  );
  const scrubField = (value: string) => maskPii(value, allowlist).maskedText;

  const scrubbedContradictions = reanchorContradictions(
    brief.contradictions.map((c) => ({
      ...c,
      title: scrubField(c.title),
      description: scrubField(c.description),
      quoteA: scrubField(c.quoteA),
      quoteB: scrubField(c.quoteB),
    })),
    sharedSourceText
  );

  return {
    ...brief,
    projectTitle: scrubField(brief.projectTitle),
    summary: scrubField(brief.summary),
    sourceText: sharedSourceText,
    items: brief.items.map((item) => ({
      ...item,
      label: scrubField(item.label),
      claim: scrubField(item.claim),
      verbatimQuote: item.verbatimQuote ? scrubField(item.verbatimQuote) : null,
      quoteSpan: null,
      riskNote: item.riskNote ? scrubField(item.riskNote) : null,
    })),
    checklist: (brief.checklist ?? buildDeliverablesChecklist(brief.items)).map(
      (chk) => ({
        ...chk,
        title: scrubField(chk.title),
        blockerNote: chk.blockerNote ? scrubField(chk.blockerNote) : null,
      })
    ),
    contradictions: scrubbedContradictions,
    questions: brief.questions.map((q) => ({
      ...q,
      question: scrubField(q.question),
      rationale: scrubField(q.rationale),
    })),
    lexicalMatches: [],
  };
}

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 =
    typeof btoa === "function"
      ? btoa(binary)
      : Buffer.from(bytes).toString("base64");
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "="
  );
  if (typeof atob === "function") {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, "base64").toString("utf8");
}

export function buildShareHash(
  brief: CompiledBrief,
  options?: { scrubPii?: boolean; allowlist?: ReadonlySet<string> | string[] }
): string {
  const safeBrief = options?.scrubPii
    ? scrubBriefForSharing(brief, options.allowlist)
    : brief;

  const truncatedSource = safeBrief.sourceText.slice(0, MAX_SHARED_SOURCE_LEN);
  const anchoredContradictions = reanchorContradictions(
    safeBrief.contradictions,
    truncatedSource
  );

  const snapshot: ShareSnapshot = {
    version: 1,
    projectTitle: safeBrief.projectTitle,
    summary: safeBrief.summary,
    readinessScore: safeBrief.readinessScore,
    providerLabel: safeBrief.providerLabel,
    sourceText: truncatedSource,
    items: safeBrief.items.map((item) => ({
      ...item,
      quoteSpan:
        item.quoteSpan && item.quoteSpan.end <= truncatedSource.length
          ? item.quoteSpan
          : null,
    })),
    checklist: safeBrief.checklist,
    contradictions: anchoredContradictions,
    questions: safeBrief.questions,
    pillars: safeBrief.pillars,
    lexicalMatches: safeBrief.lexicalMatches.filter(
      (m) => m.end <= truncatedSource.length
    ),
    downgradedHallucinations: safeBrief.downgradedHallucinations,
  };
  return `${SHARE_PREFIX}${toBase64Url(JSON.stringify(snapshot))}`;
}

export function parseShareHash(hash: string): CompiledBrief | null {
  if (!hash || !hash.startsWith(SHARE_PREFIX)) return null;
  try {
    const raw = hash.slice(SHARE_PREFIX.length);
    if (!raw || raw.length > 64000) return null;
    const parsed = JSON.parse(fromBase64Url(raw)) as Partial<ShareSnapshot>;
    if (
      parsed.version !== 1 ||
      typeof parsed.projectTitle !== "string" ||
      typeof parsed.sourceText !== "string" ||
      !Array.isArray(parsed.items) ||
      !Array.isArray(parsed.questions) ||
      !Array.isArray(parsed.pillars)
    ) {
      return null;
    }

    return {
      projectTitle: parsed.projectTitle,
      summary:
        typeof parsed.summary === "string"
          ? parsed.summary
          : "Shared proof snapshot (zero server storage).",
      mode: "offline_deterministic",
      providerLabel:
        typeof parsed.providerLabel === "string"
          ? `${parsed.providerLabel} (Shared Link)`
          : "Shared Proof Link",
      sourceText: parsed.sourceText,
      items: parsed.items,
      checklist: sanitizeChecklistEntries(parsed.checklist, parsed.items),
      lexicalMatches: Array.isArray(parsed.lexicalMatches)
        ? parsed.lexicalMatches
        : [],
      contradictions: Array.isArray(parsed.contradictions)
        ? parsed.contradictions
        : [],
      questions: parsed.questions,
      readinessScore:
        typeof parsed.readinessScore === "number" ? parsed.readinessScore : 0,
      pillars: parsed.pillars,
      downgradedHallucinations:
        typeof parsed.downgradedHallucinations === "number"
          ? parsed.downgradedHallucinations
          : 0,
    };
  } catch {
    return null;
  }
}

export function buildImportHash(text: string): string {
  return `${IMPORT_PREFIX}${toBase64Url(text.slice(0, 8000))}`;
}

export function parseImportHash(hash: string): string | null {
  if (!hash || !hash.startsWith(IMPORT_PREFIX)) return null;
  try {
    const raw = hash.slice(IMPORT_PREFIX.length);
    if (!raw || raw.length > 32000) return null;
    const decoded = fromBase64Url(raw).trim();
    return decoded ? decoded.slice(0, 8000) : null;
  } catch {
    return null;
  }
}
