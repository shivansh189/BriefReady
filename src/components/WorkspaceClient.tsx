"use client";

import * as Tabs from "@radix-ui/react-tabs";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Download,
  Edit2,
  GitCompareArrows,
  Link2,
  ListChecks,
  MoreHorizontal,
  Plug,
  Plus,
  Printer,
  RotateCcw,
  Settings,
  Share2,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { extractDesignTokens } from "@/domain/design-tokens";
import {
  type DraftSaveContext,
  type SavedDraft,
  captureDraftContext,
  clearDraftsCoordinated,
  createSavedDraftEntry,
  deleteDraftCoordinated,
  isDraftStorageKey,
  readDraftsSnapshot,
  saveDraftCoordinated,
} from "@/domain/draft-storage";
import { assessCommercialRisk } from "@/domain/estimator";
import {
  formatEditableBriefAndChecklist,
  formatEmailQuestions,
  formatJiraTasks,
  formatMarkdownBrief,
  formatWhatsAppQuestions,
} from "@/domain/exporters";
import {
  maskPii,
  remapSpanToOriginal,
  unmaskText,
} from "@/domain/pii";
import {
  type AppPreferences,
  type ByokSettings,
  type DefaultExportFormat,
  DEFAULT_PREFERENCES,
  loadPreferences,
  savePreferences,
} from "@/domain/preferences";
import {
  buildShareHash,
  parseImportHash,
  parseShareHash,
} from "@/domain/share-link";
import { SAMPLE_BRIEFS } from "@/domain/samples";
import { scanAmbiguities } from "@/domain/scanner";
import { PILLAR_META } from "@/domain/schemas";
import {
  CompiledBrief,
  addCustomChecklistItem,
  applyManualOverride,
  buildDeliverablesChecklist,
  buildOfflineDeterministicBrief,
  removeCustomChecklistItem,
  toggleChecklistItemDone,
  updateBriefMetadata,
  updateChecklistItemTitle,
  updateClientQuestion,
} from "@/domain/verifier";
import { BrandMark } from "./BrandMark";
import { ChatImportDialog } from "./ChatImportDialog";
import { EvidenceBadge } from "./EvidenceBadge";
import { IntegrationsDialog } from "./IntegrationsDialog";
import { ScopeDriftDialog } from "./ScopeDriftDialog";
import { PwaManager } from "./PwaManager";
import { SettingsModal, type SettingsTab } from "./SettingsModal";
import { ThemeSwitcher } from "./ThemeSwitcher";
import { Button } from "./liquikit/button";
import { Checkbox } from "./liquikit/checkbox";
import { GlassSegmented } from "./liquikit/glass";
import { Meter } from "./liquikit/meter";
import { XRaySourcePane } from "./XRaySourcePane";

const STORAGE_BYOK_KEY = "briefready:byok:v1";

function deriveDefaultSelectedQuestionIds(brief: CompiledBrief): Set<string> {
  const resolvedPillars = new Set(
    brief.pillars
      .filter((p) => p.status === "confirmed" || p.status === "user_confirmed")
      .map((p) => p.pillar)
  );
  return new Set(
    brief.questions
      .filter(
        (q) =>
          q.id.startsWith("q-custom-") ||
          q.id.startsWith("q-contradiction-") ||
          !resolvedPillars.has(q.pillar)
      )
      .map((q) => q.id)
  );
}

const DEFAULT_BYOK: ByokSettings = {
  mode: "demo",
  apiKey: "",
  model: "gemini-helium",
  persistInBrowser: false,
};

function getExportOptions(
  brief: CompiledBrief,
  selectedIds: Set<string>,
  emailSignature: string
): Array<{
  id: DefaultExportFormat;
  label: string;
  shortLabel: string;
  copiedLabel: string;
  content: string;
}> {
  return [
    {
      id: "whatsapp",
      label: "Copy for WhatsApp",
      shortLabel: "Copy WA",
      copiedLabel: "Copied WhatsApp",
      content: formatWhatsAppQuestions(brief, selectedIds),
    },
    {
      id: "email",
      label: "Copy Email",
      shortLabel: "Copy Email",
      copiedLabel: "Copied Email",
      content: formatEmailQuestions(brief, selectedIds, emailSignature),
    },
    {
      id: "markdown",
      label: "Copy Markdown",
      shortLabel: "Copy MD",
      copiedLabel: "Copied Markdown",
      content: formatMarkdownBrief(brief),
    },
    {
      id: "jira",
      label: "Copy Jira Tasks",
      shortLabel: "Copy Jira",
      copiedLabel: "Copied Tasks",
      content: formatJiraTasks(brief),
    },
  ];
}

export function WorkspaceClient() {
  const [rawText, setRawText] = useState("");
  const [piiEnabled, setPiiEnabled] = useState(true);
  const [allowedPiiValues, setAllowedPiiValues] = useState<Set<string>>(
    () => new Set()
  );

  const toggleAllowPiiValue = (value: string) => {
    setAllowedPiiValues((prev) => {
      const next = new Set(prev);
      if (next.has(value)) {
        next.delete(value);
      } else {
        next.add(value);
      }
      return next;
    });
  };
  const [compiledBrief, setCompiledBrief] = useState<CompiledBrief | null>(
    null
  );
  const [isEditingRaw, setIsEditingRaw] = useState(true);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [loadingStep, setLoadingStep] = useState<1 | 2 | 3>(1);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState("audit");
  const [auditFilter, setAuditFilter] = useState<
    "all" | "confirmed" | "unclear" | "missing"
  >("all");
  const [customQuestionText, setCustomQuestionText] = useState("");
  const [customQuestionPriority, setCustomQuestionPriority] = useState<
    "P0" | "P1"
  >("P0");
  const [mobilePane, setMobilePane] = useState<"source" | "audit">("source");
  const [activeHighlightId, setActiveHighlightId] = useState<string | null>(
    null
  );

  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editDraftValue, setEditDraftValue] = useState("");
  const [editingMeta, setEditingMeta] = useState(false);
  const [editTitleValue, setEditTitleValue] = useState("");
  const [editSummaryValue, setEditSummaryValue] = useState("");
  const [editingQuestionId, setEditingQuestionId] = useState<string | null>(null);
  const [editQuestionValue, setEditQuestionValue] = useState("");
  const [newChecklistText, setNewChecklistText] = useState("");
  const [editingChecklistId, setEditingChecklistId] = useState<string | null>(null);
  const [editChecklistValue, setEditChecklistValue] = useState("");

  const [selectedQuestionIds, setSelectedQuestionIds] = useState<Set<string>>(
    new Set()
  );
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [draftsMenuOpen, setDraftsMenuOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [integrationsOpen, setIntegrationsOpen] = useState(false);
  const [scopeDriftOpen, setScopeDriftOpen] = useState(false);
  const [preferences, setPreferences] = useState<AppPreferences>(DEFAULT_PREFERENCES);
  const [byokSettings, setByokSettings] = useState<ByokSettings>(DEFAULT_BYOK);
  const [savedDrafts, setSavedDrafts] = useState<SavedDraft[]>([]);
  const draftsMenuRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const auditGenerationRef = useRef(0);
  const auditAbortRef = useRef<AbortController | null>(null);
  const draftClearDeleteGenRef = useRef(0);
  const rawTextRef = useRef(rawText);

  const updateRawText = (nextText: string) => {
    rawTextRef.current = nextText;
    // Invalidate & abort any in-flight audit so stale results can never overwrite edited source text
    if (auditAbortRef.current) {
      auditAbortRef.current.abort();
      auditAbortRef.current = null;
    }
    auditGenerationRef.current += 1;
    setIsAnalyzing(false);
    setRawText(nextText);
  };

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const loadedPrefs = loadPreferences();
        setPreferences(loadedPrefs);
        setPiiEnabled(loadedPrefs.defaultPiiMasking);
        const savedByok = localStorage.getItem(STORAGE_BYOK_KEY);
        if (savedByok) {
          const parsed = JSON.parse(savedByok) as ByokSettings;
          if (parsed.persistInBrowser) {
            setByokSettings(parsed);
          }
        }
        setSavedDrafts(readDraftsSnapshot());
        const hash = window.location.hash;
        const sharedBrief = parseShareHash(hash);
        if (sharedBrief) {
          rawTextRef.current = sharedBrief.sourceText;
          setRawText(sharedBrief.sourceText);
          setCompiledBrief(sharedBrief);
          setSelectedQuestionIds(deriveDefaultSelectedQuestionIds(sharedBrief));
          setIsEditingRaw(false);
          setMobilePane("audit");
        } else {
          const importedText = parseImportHash(hash);
          if (importedText) {
            rawTextRef.current = importedText;
            setRawText(importedText);
            setIsEditingRaw(true);
            setMobilePane("source");
          } else {
            const params = new URLSearchParams(window.location.search);
            const sampleParam = params.get("sample");
            if (sampleParam) {
              const found = SAMPLE_BRIEFS.find((s) => s.id === sampleParam);
              if (found) {
                rawTextRef.current = found.text;
                setRawText(found.text);
              }
            }
          }
        }
      } catch {
        // Ignore storage read issues
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setMoreMenuOpen(false);
        setSettingsTab("general");
        setSettingsOpen(true);
      } else if (e.key === "Escape") {
        setMoreMenuOpen(false);
        setDraftsMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (draftsMenuRef.current && !draftsMenuRef.current.contains(target)) {
        setDraftsMenuOpen(false);
      }
      if (moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    const onStorage = (e: StorageEvent) => {
      if (isDraftStorageKey(e.key)) {
        setSavedDrafts(readDraftsSnapshot());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const saveByokSettings = (next: ByokSettings) => {
    setByokSettings(next);
    try {
      if (next.persistInBrowser && next.mode !== "demo") {
        localStorage.setItem(STORAGE_BYOK_KEY, JSON.stringify(next));
      } else {
        localStorage.removeItem(STORAGE_BYOK_KEY);
      }
    } catch {
      // Ignore storage write issues
    }
  };

  const persistDraft = (
    text: string,
    brief: CompiledBrief,
    explicitSelectedIds?: Set<string>,
    contextOverride?: DraftSaveContext
  ) => {
    if (!preferences.autoSaveDrafts) return;
    const clearDeleteGen = draftClearDeleteGenRef.current;
    const entry = createSavedDraftEntry(
      text,
      brief,
      explicitSelectedIds ?? selectedQuestionIds,
      undefined,
      contextOverride
    );
    void saveDraftCoordinated(entry)
      .then(() => {
        // Refresh from storage whenever no local clear/delete happened while
        // this save was pending (so cross-tab storage events never drop it).
        if (clearDeleteGen === draftClearDeleteGenRef.current) {
          setSavedDrafts(readDraftsSnapshot());
        }
      })
      .catch(() => {
        if (clearDeleteGen === draftClearDeleteGenRef.current) {
          setSavedDrafts(readDraftsSnapshot());
        }
      });
  };

  const deleteSavedDraft = (draftId: string, draftRawText?: string) => {
    const clearDeleteGen = ++draftClearDeleteGenRef.current;
    void deleteDraftCoordinated(draftId, undefined, draftRawText)
      .then((next) => {
        if (clearDeleteGen === draftClearDeleteGenRef.current) {
          setSavedDrafts(next);
        }
      })
      .catch(() => {
        if (clearDeleteGen === draftClearDeleteGenRef.current) {
          setSavedDrafts(readDraftsSnapshot());
          setErrorMessage("Could not delete saved draft from browser storage.");
        }
      });
  };

  const detectedDesignTokens = useMemo(
    () =>
      compiledBrief ? extractDesignTokens(compiledBrief.sourceText) : null,
    [compiledBrief]
  );

  const runAudit = async () => {
    const submittedText = rawText;
    if (!submittedText.trim()) return;

    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;
    const generation = ++auditGenerationRef.current;
    const auditDraftContext = captureDraftContext(submittedText);

    setIsAnalyzing(true);
    setErrorMessage(null);
    setLoadingStep(1);

    const stepTimer1 = setTimeout(() => {
      if (generation === auditGenerationRef.current) setLoadingStep(2);
    }, 350);
    const stepTimer2 = setTimeout(() => {
      if (generation === auditGenerationRef.current) setLoadingStep(3);
    }, 900);

    try {
      const piiResult = piiEnabled
        ? maskPii(submittedText, allowedPiiValues)
        : { maskedText: submittedText, replacements: [], maskedCount: 0 };

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (byokSettings.mode !== "demo" && byokSettings.apiKey.trim()) {
        headers["x-byok-provider"] = byokSettings.mode;
        headers["x-byok-key"] = byokSettings.apiKey.trim();
        headers["x-byok-model"] = byokSettings.model;
      }

      let serverBrief: CompiledBrief;
      try {
        const res = await fetch("/api/analyze", {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            text: piiResult.maskedText,
            scopeProfile: preferences.scopeProfile,
            customRiskTerms: preferences.customRiskTerms,
          }),
        });

        if (!res.ok) {
          const errData = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(errData.error || `Request failed (${res.status})`);
        }

        serverBrief = (await res.json()) as CompiledBrief;
      } catch (fetchErr) {
        if (
          controller.signal.aborted ||
          generation !== auditGenerationRef.current
        ) {
          return;
        }
        const isNetworkError =
          fetchErr instanceof TypeError ||
          (typeof navigator !== "undefined" && !navigator.onLine);
        if (!isNetworkError) throw fetchErr;
        serverBrief = buildOfflineDeterministicBrief(
          piiResult.maskedText,
          "Offline or network unreachable. Compiled locally using the Offline Deterministic Engine.",
          preferences.customRiskTerms
        );
      }

      if (generation !== auditGenerationRef.current) return;

      // Merge custom studio red-flag terms into lexicalMatches cleanly
      const customMatches = scanAmbiguities(
        piiResult.maskedText,
        preferences.customRiskTerms
      ).filter((m) => m.category === "custom_risk");
      const mergedLexical = [
        ...serverBrief.lexicalMatches,
        ...customMatches.filter(
          (cm) =>
            !serverBrief.lexicalMatches.some(
              (sm) => cm.start < sm.end && cm.end > sm.start
            )
        ),
      ].sort((a, b) => a.start - b.start);

      const enrichedServerBrief: CompiledBrief = {
        ...serverBrief,
        lexicalMatches: mergedLexical,
      };

      const restoredBrief: CompiledBrief =
        piiResult.replacements.length > 0
          ? {
              ...enrichedServerBrief,
              sourceText: submittedText,
              projectTitle: unmaskText(
                enrichedServerBrief.projectTitle,
                piiResult.replacements
              ),
              summary: unmaskText(
                enrichedServerBrief.summary,
                piiResult.replacements
              ),
              questions: enrichedServerBrief.questions.map((q) => ({
                ...q,
                question: unmaskText(q.question, piiResult.replacements),
                rationale: unmaskText(q.rationale, piiResult.replacements),
              })),
              items: enrichedServerBrief.items.map((item) => ({
                ...item,
                claim: unmaskText(item.claim, piiResult.replacements),
                verbatimQuote: item.verbatimQuote
                  ? unmaskText(item.verbatimQuote, piiResult.replacements)
                  : null,
                quoteSpan: item.quoteSpan
                  ? remapSpanToOriginal(
                      item.quoteSpan.start,
                      item.quoteSpan.end,
                      piiResult.replacements
                    )
                  : null,
              })),
              checklist: (
                enrichedServerBrief.checklist ??
                buildDeliverablesChecklist(enrichedServerBrief.items)
              ).map((chk) => ({
                ...chk,
                title: unmaskText(chk.title, piiResult.replacements),
                blockerNote: chk.blockerNote
                  ? unmaskText(chk.blockerNote, piiResult.replacements)
                  : null,
              })),
              contradictions: enrichedServerBrief.contradictions.map((c) => {
                const remappedA = remapSpanToOriginal(
                  c.spanA.start,
                  c.spanA.end,
                  piiResult.replacements
                );
                const remappedB = remapSpanToOriginal(
                  c.spanB.start,
                  c.spanB.end,
                  piiResult.replacements
                );
                return {
                  ...c,
                  quoteA: unmaskText(c.quoteA, piiResult.replacements),
                  quoteB: unmaskText(c.quoteB, piiResult.replacements),
                  spanA: remappedA,
                  spanB: remappedB,
                };
              }),
              lexicalMatches: enrichedServerBrief.lexicalMatches.map((lex) => {
                const remapped = remapSpanToOriginal(
                  lex.start,
                  lex.end,
                  piiResult.replacements
                );
                return {
                  ...lex,
                  start: remapped.start,
                  end: remapped.end,
                  term: submittedText.slice(remapped.start, remapped.end),
                };
              }),
            }
          : enrichedServerBrief;

      if (
        generation !== auditGenerationRef.current ||
        rawTextRef.current !== submittedText
      ) {
        return;
      }

      const defaultSelected = deriveDefaultSelectedQuestionIds(restoredBrief);
      setCompiledBrief(restoredBrief);
      setSelectedQuestionIds(defaultSelected);
      setIsEditingRaw(false);
      setActiveTab("audit");
      setMobilePane("audit");
      persistDraft(
        submittedText,
        restoredBrief,
        defaultSelected,
        auditDraftContext
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        generation !== auditGenerationRef.current
      ) {
        return;
      }
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to audit brief."
      );
    } finally {
      clearTimeout(stepTimer1);
      clearTimeout(stepTimer2);
      if (generation === auditGenerationRef.current) {
        setIsAnalyzing(false);
      }
    }
  };

  const handleCopy = async (label: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedTarget(label);
      setTimeout(() => setCopiedTarget(null), 1800);
    } catch {
      try {
        const helper = document.createElement("textarea");
        helper.value = content;
        helper.setAttribute("readonly", "");
        helper.style.position = "fixed";
        helper.style.opacity = "0";
        document.body.appendChild(helper);
        helper.select();
        const copied = document.execCommand("copy");
        document.body.removeChild(helper);
        if (!copied) {
          setErrorMessage("Could not copy automatically. Select and copy manually.");
          return;
        }
        setCopiedTarget(label);
        setTimeout(() => setCopiedTarget(null), 1800);
      } catch {
        setErrorMessage("Could not copy automatically. Select and copy manually.");
      }
    }
  };

  const handleSaveOverride = (itemId: string, overrideValue = editDraftValue) => {
    if (!compiledBrief) return;
    const updated = applyManualOverride(compiledBrief, itemId, overrideValue);
    let nextSelected = selectedQuestionIds;

    const targetItem = updated.items.find((i) => i.id === itemId);
    if (targetItem) {
      const pillarFullyConfirmed = updated.items
        .filter((i) => i.pillar === targetItem.pillar)
        .every((i) => i.status === "confirmed" || i.status === "user_confirmed");
      if (pillarFullyConfirmed) {
        const copy = new Set(selectedQuestionIds);
        for (const q of updated.questions) {
          if (
            q.pillar === targetItem.pillar &&
            !q.id.startsWith("q-custom-") &&
            !q.id.startsWith("q-contradiction-")
          ) {
            copy.delete(q.id);
          }
        }
        nextSelected = copy;
        setSelectedQuestionIds(copy);
      }
    }

    setCompiledBrief(updated);
    persistDraft(rawText, updated, nextSelected);
    setEditingItemId(null);
    setEditDraftValue("");
  };

  const handleSaveBriefMeta = () => {
    if (!compiledBrief) return;
    const updated = updateBriefMetadata(compiledBrief, {
      projectTitle: editTitleValue,
      summary: editSummaryValue,
    });
    setCompiledBrief(updated);
    persistDraft(rawText, updated);
    setEditingMeta(false);
  };

  const handleSaveQuestionEdit = (questionId: string) => {
    if (!compiledBrief) return;
    const updated = updateClientQuestion(compiledBrief, questionId, {
      question: editQuestionValue,
    });
    setCompiledBrief(updated);
    persistDraft(rawText, updated);
    setEditingQuestionId(null);
    setEditQuestionValue("");
  };

  const handleToggleQuestionPriority = (
    questionId: string,
    currentPriority: "P0" | "P1"
  ) => {
    if (!compiledBrief) return;
    const updated = updateClientQuestion(compiledBrief, questionId, {
      priority: currentPriority === "P0" ? "P1" : "P0",
    });
    setCompiledBrief(updated);
    persistDraft(rawText, updated);
  };

  const jumpToQuote = (spanId: string) => {
    setIsEditingRaw(false);
    setMobilePane("source");
    setActiveHighlightId(null);
    requestAnimationFrame(() => {
      setActiveHighlightId(spanId);
    });
  };

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-canvas text-ink">
      <div className="no-print sticky top-2 z-30 mx-auto w-full max-w-[1440px] shrink-0 px-3 sm:top-3 sm:px-6">
        <div className="w-full rounded-2xl border border-hairline/90 bg-surface/80 shadow-[0_12px_36px_-10px_rgba(0,0,0,0.12)] [[data-theme=dark]_&]:shadow-[0_16px_40px_-10px_rgba(0,0,0,0.55)] backdrop-blur-xl squircle-card">
          <header className="flex w-full items-center justify-between gap-2 p-2">
            <div className="flex min-w-0 shrink-0 items-center gap-2">
              <Link
                href="/"
                className="flex shrink-0 items-center gap-2 text-[15px] font-semibold tracking-tight text-ink focus-visible:ring-2 focus-visible:ring-accent"
              >
                <BrandMark size={28} />
                <span>BriefReady</span>
              </Link>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              {savedDrafts.length > 0 && (
                <div ref={draftsMenuRef} className="relative hidden sm:block">
                  <button
                    type="button"
                    aria-label="Load saved draft"
                    aria-expanded={draftsMenuOpen}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setDraftsMenuOpen((v) => !v);
                    }}
                    className="tactile-btn inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline bg-surface/90 px-3 text-xs font-medium text-ink hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span>Saved Drafts</span>
                    <span className="font-mono text-[11px] text-ink-secondary">
                      ({savedDrafts.length})
                    </span>
                    <ChevronDown
                      className="h-3.5 w-3.5 text-ink-secondary"
                      strokeWidth={1.5}
                    />
                  </button>
                  {draftsMenuOpen && (
                    <div className="absolute right-0 z-40 mt-2 w-72 rounded-xl border border-hairline bg-surface p-1.5 shadow-lg squircle-card">
                      {savedDrafts.map((d) => (
                        <div
                          key={d.id}
                          className="flex items-center gap-1 rounded-lg hover:bg-subtle"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setDraftsMenuOpen(false);
                              updateRawText(d.rawText);
                              setCompiledBrief(d.brief);
                              setSelectedQuestionIds(
                                d.selectedQuestionIds
                                  ? new Set(d.selectedQuestionIds)
                                  : deriveDefaultSelectedQuestionIds(d.brief)
                              );
                              setIsEditingRaw(false);
                            }}
                            className="flex min-w-0 flex-1 items-center justify-between gap-2 px-3 py-2 text-left text-xs text-ink"
                          >
                            <span className="truncate font-medium">{d.title}</span>
                            <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-muted">
                              {d.updatedAt}
                            </span>
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete draft ${d.title}`}
                            onClick={() => deleteSavedDraft(d.id, d.rawText)}
                            className="mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-surface hover:text-[var(--ev-missing-ink)]"
                          >
                            <X className="h-3 w-3" strokeWidth={1.5} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <PwaManager />

              <ThemeSwitcher />

              <button
                type="button"
                aria-label="Handoff and export"
                onClick={() => setIntegrationsOpen(true)}
                className="tactile-btn inline-flex h-8 w-8 items-center justify-center gap-1.5 rounded-lg border border-hairline bg-surface/90 text-xs font-medium text-ink hover:border-strong sm:w-auto sm:px-3 focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Share2
                  className="h-3.5 w-3.5 text-ink-secondary"
                  strokeWidth={1.5}
                />
                <span className="hidden sm:inline">Handoff</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSettingsTab("connectors");
                  setSettingsOpen(true);
                }}
                className="tactile-btn hidden h-8 items-center gap-1.5 rounded-lg border border-hairline bg-surface/90 px-3 text-xs font-medium text-ink hover:border-strong md:inline-flex focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Plug
                  className="h-3.5 w-3.5 text-ink-secondary"
                  strokeWidth={1.5}
                />
                <span>Connectors</span>
              </button>

              <button
                type="button"
                aria-label="Open settings"
                onClick={() => {
                  setSettingsTab("general");
                  setSettingsOpen(true);
                }}
                className="tactile-btn inline-flex h-8 w-8 items-center justify-center gap-1.5 rounded-lg border border-hairline bg-surface/90 text-xs font-medium text-ink hover:border-strong sm:w-auto sm:px-3 focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Settings
                  className="h-3.5 w-3.5 text-ink-secondary"
                  strokeWidth={1.5}
                />
                <span className="hidden sm:inline">Settings</span>
                <kbd className="hidden rounded bg-subtle px-1 py-0.5 font-mono text-[10px] text-ink-secondary lg:inline">
                  ⌘,
                </kbd>
              </button>

              <div ref={moreMenuRef} className="relative">
                <button
                  type="button"
                  aria-label="More options"
                  aria-expanded={moreMenuOpen}
                  onClick={() => setMoreMenuOpen((v) => !v)}
                  className="tactile-btn inline-flex h-8 w-8 items-center justify-center rounded-lg border border-hairline bg-surface/90 text-ink hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <MoreHorizontal className="h-4 w-4" strokeWidth={1.5} />
                </button>
                {moreMenuOpen && (
                  <div className="absolute right-0 z-40 mt-2 w-56 rounded-xl border border-hairline bg-surface p-1.5 shadow-lg squircle-card">
                    {savedDrafts.length > 0 && (
                      <div className="mb-1 border-b border-hairline pb-1 sm:hidden">
                        <div className="px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-ink-muted">
                          Saved Drafts ({savedDrafts.length})
                        </div>
                        {savedDrafts.map((d) => (
                          <button
                            key={d.id}
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              updateRawText(d.rawText);
                              setCompiledBrief(d.brief);
                              setSelectedQuestionIds(
                                d.selectedQuestionIds
                                  ? new Set(d.selectedQuestionIds)
                                  : deriveDefaultSelectedQuestionIds(d.brief)
                              );
                              setIsEditingRaw(false);
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left text-xs text-ink hover:bg-subtle"
                          >
                            <span className="truncate font-medium">
                              {d.title}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-muted">
                              {d.updatedAt}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setImportOpen(true);
                      }}
                      className="flex w-full items-center rounded-lg px-3 py-2 text-left text-xs text-ink hover:bg-subtle"
                    >
                      Import Chat (.zip / .txt)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setSettingsTab("ai");
                        setSettingsOpen(true);
                      }}
                      className="flex w-full items-center rounded-lg px-3 py-2 text-left text-xs text-ink hover:bg-subtle"
                    >
                      AI &amp; BYOK Keys ({byokSettings.mode.toUpperCase()})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setSettingsTab("connectors");
                        setSettingsOpen(true);
                      }}
                      className="flex w-full items-center rounded-lg px-3 py-2 text-left text-xs text-ink hover:bg-subtle"
                    >
                      Connectors &amp; Webhooks
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        window.print();
                      }}
                      className="flex w-full items-center rounded-lg px-3 py-2 text-left text-xs text-ink hover:bg-subtle"
                    >
                      Print / Save PDF
                    </button>
                    <div className="my-1 border-t border-hairline" />
                    <button
                      type="button"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        updateRawText("");
                        setCompiledBrief(null);
                        setIsEditingRaw(true);
                      }}
                      className="flex w-full items-center rounded-lg px-3 py-2 text-left text-xs text-[var(--ev-missing-ink)] hover:bg-[var(--ev-missing-bg)]"
                    >
                      Reset Workspace
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>
        </div>
      </div>

      <main className="mx-auto flex w-full max-w-[1440px] flex-1 min-h-0 flex-col px-2.5 pb-2.5 pt-2 sm:px-6 sm:pt-4 lg:pb-5">
        <div className="grid flex-1 min-h-0 grid-cols-1 gap-4 lg:grid-cols-12 lg:gap-5">
          <div
            className={`no-print min-h-0 lg:col-span-5 lg:flex lg:flex-col ${
              mobilePane === "source" ? "flex flex-1 flex-col" : "hidden lg:flex"
            }`}
          >
            <XRaySourcePane
              rawText={rawText}
              onChangeText={(nextText) => {
                updateRawText(nextText);
                if (!nextText) {
                  setCompiledBrief(null);
                  setErrorMessage(null);
                }
              }}
              piiEnabled={piiEnabled}
              onTogglePii={setPiiEnabled}
              allowedPiiValues={allowedPiiValues}
              onToggleAllowPiiValue={toggleAllowPiiValue}
              compiledBrief={compiledBrief}
              isEditingRaw={isEditingRaw}
              onToggleEditRaw={setIsEditingRaw}
              activeHighlightId={activeHighlightId}
              onSelectSpan={(itemId, spanId) => {
                setActiveHighlightId(spanId);
                if (itemId) {
                  setActiveTab("audit");
                  setMobilePane("audit");
                }
              }}
              onAudit={runAudit}
              onOpenImport={() => setImportOpen(true)}
              byokSettings={byokSettings}
              isAnalyzing={isAnalyzing}
            />
          </div>

          <div
            className={`print-only-full min-h-0 lg:col-span-7 lg:flex lg:flex-col ${
              mobilePane === "audit" ? "flex flex-1 flex-col" : "hidden lg:flex"
            }`}
          >
            <section
              aria-label="Audit and Compiled Brief"
              className="flex h-full min-h-0 flex-col overflow-hidden rounded-[22px] border border-hairline bg-surface squircle-card"
            >
              {isAnalyzing ? (
                <div className="flex-1 overflow-y-auto p-5 pb-28 sm:p-6 lg:pb-6">
                  <div className="flex items-center justify-between gap-4 border-b border-hairline pb-4">
                    <div>
                      <h2 className="text-sm font-semibold text-ink">
                        Compiling Evidence-First Brief
                      </h2>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {[
                          { step: 1, label: "1. Lexical Scan" },
                          { step: 2, label: "2. Claim Extraction" },
                          { step: 3, label: "3. Quote Verification" },
                        ].map((s) => (
                          <span
                            key={s.step}
                            className={`rounded-md border px-2 py-0.5 font-mono text-[11px] ${
                              loadingStep >= s.step
                                ? "border-strong bg-subtle font-medium text-ink"
                                : "border-hairline bg-canvas text-ink-muted"
                            }`}
                          >
                            {s.label}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="skeleton-line h-12 w-24 rounded-lg" />
                  </div>

                  {/* Zero-bloat skeleton mirroring exact 3x2 pillar grid & audit cards */}
                  <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {Array.from({ length: 6 }).map((_, idx) => (
                      <div
                        key={idx}
                        className="rounded-lg border border-hairline bg-subtle/40 p-2.5"
                      >
                        <div className="skeleton-line h-3 w-20 rounded" />
                        <div className="skeleton-line mt-2 h-4 w-12 rounded" />
                      </div>
                    ))}
                  </div>

                  <div className="mt-5 space-y-3">
                    {Array.from({ length: 3 }).map((_, idx) => (
                      <div
                        key={idx}
                        className="rounded-xl border border-hairline bg-surface p-4"
                      >
                        <div className="flex items-center justify-between">
                          <div className="skeleton-line h-3.5 w-32 rounded" />
                          <div className="skeleton-line h-5 w-20 rounded-md" />
                        </div>
                        <div className="skeleton-line mt-3 h-4 w-5/6 rounded" />
                        <div className="skeleton-line mt-2 h-3 w-1/2 rounded" />
                      </div>
                    ))}
                  </div>
                </div>
              ) : errorMessage ? (
                <div className="overflow-y-auto p-5 pb-28 sm:p-6 lg:pb-6">
                  <div className="flex items-start gap-3 rounded-xl border border-[var(--ev-missing-border)] bg-[var(--ev-missing-bg)] p-4 text-xs text-[var(--ev-missing-ink)]">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.5} />
                    <div className="flex-1">
                      <p className="font-semibold">Audit could not complete</p>
                      <p className="mt-1">{errorMessage}</p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={runAudit}
                          disabled={!rawText.trim()}
                          className="tactile-btn rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
                        >
                          Retry Audit
                        </button>
                        <button
                          type="button"
                          onClick={() => setErrorMessage(null)}
                          className="tactile-btn rounded-lg border border-[var(--ev-missing-border)] bg-surface/80 px-3 py-1.5 text-xs font-medium text-[var(--ev-missing-ink)] hover:bg-surface"
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : !compiledBrief ? (
                <div className="flex flex-1 min-h-0 flex-col items-center justify-center p-6 pb-28 text-center sm:p-8 lg:pb-8">
                  <BrandMark size={36} />
                  <h2 className="mt-4 text-base font-semibold text-ink">
                    Paste a client message to begin
                  </h2>
                  <p className="mt-1.5 max-w-md text-xs leading-relaxed text-ink-secondary">
                    Select a sample brief or paste any raw client message on the left, then click <strong>Audit Brief</strong> to inspect verified quotes, ambiguity risks, and locked <code className="font-mono">To be confirmed</code> fields.
                  </p>
                </div>
              ) : (
                <motion.div
                  key={compiledBrief.projectTitle + compiledBrief.sourceText.length}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                  className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:overflow-hidden"
                >
                  <div className="shrink-0 border-b border-hairline p-3.5 sm:p-5">
                    {compiledBrief.mode === "offline_deterministic" &&
                      compiledBrief.fallbackReason && (
                        <div className="no-print mb-4 flex items-start gap-2.5 rounded-lg border border-[var(--ev-unclear-border)] bg-[var(--ev-unclear-bg)] px-3.5 py-2.5 text-xs text-[var(--ev-unclear-ink)]">
                          <AlertTriangle
                            className="mt-0.5 h-4 w-4 shrink-0"
                            strokeWidth={1.5}
                          />
                          <span>{compiledBrief.fallbackReason}</span>
                        </div>
                      )}

                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h1 className="text-lg font-semibold tracking-tight text-ink">
                            {compiledBrief.projectTitle}
                          </h1>
                          <span className="rounded-md border border-hairline bg-subtle px-2 py-0.5 font-mono text-[11px] text-ink-secondary">
                            {compiledBrief.providerLabel}
                          </span>
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                          {compiledBrief.summary}
                        </p>
                        <div className="no-print mt-3 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setScopeDriftOpen(true)}
                            className="tactile-btn inline-flex h-7 items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5 text-[11px] font-medium text-ink hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <GitCompareArrows className="h-3 w-3 text-ink-secondary" strokeWidth={1.6} />
                            <span>Compare Scope Drift</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const hash = buildShareHash(compiledBrief, {
                                scrubPii: piiEnabled,
                                allowlist: allowedPiiValues,
                              });
                              const url = `${window.location.origin}${window.location.pathname}${hash}`;
                              handleCopy("proof-link", url);
                            }}
                            className="tactile-btn inline-flex h-7 items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5 text-[11px] font-medium text-ink hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {copiedTarget === "proof-link" ? (
                              <Check className="h-3 w-3 text-[#10B981]" strokeWidth={1.75} />
                            ) : (
                              <Link2 className="h-3 w-3 text-ink-secondary" strokeWidth={1.6} />
                            )}
                            <span>
                              {copiedTarget === "proof-link"
                                ? piiEnabled
                                  ? "PII-Safe Link Copied"
                                  : "Proof Link Copied"
                                : "Share Proof Link"}
                            </span>
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        {compiledBrief.downgradedHallucinations > 0 && (
                          <div className="rounded-lg border border-hairline bg-subtle px-3 py-1.5 text-right">
                            <div className="font-mono text-xs font-semibold tabular-nums text-ink">
                              {compiledBrief.downgradedHallucinations} blocked
                            </div>
                            <div className="text-[10px] text-ink-secondary">
                              Unverified claims
                            </div>
                          </div>
                        )}

                        <div className="rounded-lg border border-hairline bg-subtle px-3.5 py-2 text-right">
                          <div className="flex items-center justify-end gap-2.5">
                            <div className="w-16">
                              <Meter
                                aria-label="Brief readiness score"
                                value={compiledBrief.readinessScore}
                                min={0}
                                max={100}
                                tint="var(--accent-primary)"
                              />
                            </div>
                            <span className="font-mono text-xl font-semibold tabular-nums text-ink">
                              {compiledBrief.readinessScore}%
                            </span>
                          </div>
                          <div className="text-[10px] font-medium uppercase tracking-wider text-ink-secondary">
                            Readiness
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {compiledBrief.pillars.map((p) => (
                        <div
                          key={p.pillar}
                          className="rounded-lg border border-hairline bg-subtle/60 px-2.5 py-2"
                        >
                          <div className="truncate text-[11px] font-medium text-ink-secondary">
                            {p.label}
                          </div>
                          <div className="mt-1 flex items-baseline justify-between font-mono text-xs tabular-nums">
                            <span className="font-semibold text-ink">
                              {p.earned}/{p.weight}
                            </span>
                            <span className="text-[10px] text-ink-muted">
                              {p.status === "confirmed"
                                ? "Verified"
                                : p.status === "user_confirmed"
                                ? "Edited"
                                : p.status === "unclear"
                                ? "Unclear"
                                : "Missing"}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>

                    {(() => {
                      const risk = assessCommercialRisk(compiledBrief);
                      const badgeTone =
                        risk.riskLevel === "high"
                          ? "border-[var(--ev-missing-border)] bg-[var(--ev-missing-bg)] text-[var(--ev-missing-ink)]"
                          : risk.riskLevel === "moderate"
                          ? "border-[var(--ev-unclear-border)] bg-[var(--ev-unclear-bg)] text-[var(--ev-unclear-ink)]"
                          : "border-[var(--ev-confirmed-border)] bg-[var(--ev-confirmed-bg)] text-[var(--ev-confirmed-ink)]";
                      return (
                        <div
                          className={`mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-xs ${badgeTone}`}
                        >
                          <div>
                            <span className="font-semibold">{risk.verdict}:</span>{" "}
                            {risk.summary}
                          </div>
                          <span className="rounded bg-surface/60 px-2 py-0.5 font-mono text-[11px] font-semibold">
                            +{risk.recommendedBufferPct}% Buffer
                          </span>
                        </div>
                      );
                    })()}

                    {compiledBrief.contradictions.length > 0 && (
                      <div className="mt-4 space-y-2">
                        {compiledBrief.contradictions.map((c) => (
                          <div
                            key={c.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--ev-missing-border)] bg-[var(--ev-missing-bg)] px-3.5 py-2.5 text-xs text-[var(--ev-missing-ink)]"
                          >
                            <div className="flex items-start gap-2">
                              <ShieldAlert
                                className="mt-0.5 h-4 w-4 shrink-0"
                                strokeWidth={1.5}
                              />
                              <div>
                                <span className="font-semibold">{c.title}:</span>{" "}
                                {c.description}{" "}
                                <span className="font-mono text-[11px]">
                                  (
                                  {c.spanA.end > c.spanA.start ? (
                                    <button
                                      type="button"
                                      onClick={() => jumpToQuote(`contra-${c.id}-a`)}
                                      className="underline decoration-dotted underline-offset-2 hover:opacity-80"
                                    >
                                      &ldquo;{c.quoteA}&rdquo;
                                    </button>
                                  ) : (
                                    <span>&ldquo;{c.quoteA}&rdquo;</span>
                                  )}{" "}
                                  vs{" "}
                                  {c.spanB.end > c.spanB.start ? (
                                    <button
                                      type="button"
                                      onClick={() => jumpToQuote(`contra-${c.id}-b`)}
                                      className="underline decoration-dotted underline-offset-2 hover:opacity-80"
                                    >
                                      &ldquo;{c.quoteB}&rdquo;
                                    </button>
                                  ) : (
                                    <span>&ldquo;{c.quoteB}&rdquo;</span>
                                  )}
                                  )
                                </span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <Tabs.Root
                    value={activeTab}
                    onValueChange={setActiveTab}
                    className="flex flex-col lg:min-h-0 lg:flex-1"
                  >
                    <div className="no-print no-scrollbar shrink-0 overflow-x-auto overflow-y-hidden border-b border-hairline bg-subtle/50 px-3 py-2 sm:px-5 sm:py-2.5">
                      <GlassSegmented
                        aria-label="Brief workspace sections"
                        value={activeTab}
                        onValueChange={setActiveTab}
                        height={34}
                        options={[
                          { value: "audit", label: "Scope Audit" },
                          { value: "brief", label: "Editable Brief" },
                          {
                            value: "export",
                            label: `Questions (${compiledBrief.questions.length})`,
                          },
                        ]}
                      />
                    </div>

                    <Tabs.Content value="audit" className="space-y-2.5 p-3.5 sm:space-y-3 sm:p-5 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
                      <div className="no-print no-scrollbar flex max-w-full items-center justify-between gap-2 overflow-x-auto pb-1">
                        <GlassSegmented
                          aria-label="Filter scope audit items"
                          value={auditFilter}
                          onValueChange={(v) =>
                            setAuditFilter(
                              v as "all" | "confirmed" | "unclear" | "missing"
                            )
                          }
                          height={30}
                          options={[
                            { value: "all", label: "All" },
                            { value: "confirmed", label: "Confirmed" },
                            { value: "unclear", label: "Unclear" },
                            { value: "missing", label: "Missing" },
                          ]}
                        />
                      </div>

                      {compiledBrief.items
                        .filter((item) => {
                          if (auditFilter === "all") return true;
                          if (auditFilter === "confirmed") {
                            return (
                              item.status === "confirmed" ||
                              item.status === "user_confirmed"
                            );
                          }
                          return item.status === auditFilter;
                        })
                        .map((item) => (
                        <div
                          key={item.id}
                          className="rounded-xl border border-hairline bg-surface p-4 transition hover:border-strong"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-ink">
                                {item.label}
                              </span>
                              <span className="rounded-md bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary">
                                {PILLAR_META[item.pillar].label}
                              </span>
                            </div>
                            <EvidenceBadge status={item.status} />
                          </div>

                          <p className="mt-2 text-sm text-ink">
                            {item.claim}
                          </p>

                          {item.id === "det-design-specs" &&
                            detectedDesignTokens &&
                            (detectedDesignTokens.uniqueColors.length > 0 ||
                              detectedDesignTokens.uniqueFonts.length > 0) && (
                              <div className="mt-3 space-y-2 rounded-xl border border-hairline/80 bg-subtle/40 p-2.5">
                                {detectedDesignTokens.uniqueColors.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {detectedDesignTokens.uniqueColors.map(
                                      (hex) => (
                                        <span
                                          key={hex}
                                          className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-surface px-2 py-0.5 font-mono text-[10px] text-ink"
                                        >
                                          <span
                                            aria-hidden="true"
                                            className="h-2.5 w-2.5 rounded-[3px] border border-black/15"
                                            style={{ backgroundColor: hex }}
                                          />
                                          {hex}
                                        </span>
                                      )
                                    )}
                                  </div>
                                )}
                                {detectedDesignTokens.uniqueFonts.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {detectedDesignTokens.uniqueFonts.map(
                                      (font) => (
                                        <span
                                          key={font}
                                          className="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface px-2 py-0.5 font-mono text-[10px] text-ink-secondary"
                                        >
                                          <span className="font-sans text-[10px] font-semibold text-ink">
                                            Aa
                                          </span>
                                          {font}
                                        </span>
                                      )
                                    )}
                                  </div>
                                )}
                              </div>
                            )}

                          {item.verbatimQuote && item.quoteSpan && (
                            <button
                              type="button"
                              onClick={() => jumpToQuote(`item-${item.id}`)}
                              className="no-print tactile-btn mt-2.5 inline-flex items-center gap-1.5 rounded-md border border-hairline bg-subtle px-2.5 py-1 text-left font-mono text-[11px] tabular-nums text-ink-secondary hover:border-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              <span>
                                Receipt [{item.quoteSpan.start}:
                                {item.quoteSpan.end}]: &ldquo;
                                {item.verbatimQuote}&rdquo;
                              </span>
                            </button>
                          )}

                          {item.riskNote && item.status !== "confirmed" && (
                            <p className="mt-2 text-xs text-ink-secondary">
                              {item.riskNote}
                            </p>
                          )}
                        </div>
                      ))}
                    </Tabs.Content>

                    <Tabs.Content value="brief" className="space-y-4 p-3.5 sm:space-y-5 sm:p-5 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
                      <div className="no-print flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-3">
                        <p className="max-w-lg text-xs text-ink-secondary">
                          Unresolved items stay locked as{" "}
                          <code className="font-mono text-ink">
                            To be confirmed
                          </code>
                          . Edit any field or deliverable inline and copy the
                          updated brief + checklist anytime.
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              handleCopy(
                                "brief-checklist",
                                formatEditableBriefAndChecklist(compiledBrief)
                              )
                            }
                            className="tactile-btn inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {copiedTarget === "brief-checklist" ? (
                              <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                            ) : (
                              <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                            )}
                            <span>
                              {copiedTarget === "brief-checklist"
                                ? "Brief & Checklist Copied"
                                : "Copy Brief & Checklist"}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMeta(true);
                              setEditTitleValue(compiledBrief.projectTitle);
                              setEditSummaryValue(compiledBrief.summary);
                            }}
                            className="tactile-btn inline-flex items-center gap-1 rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-secondary hover:border-strong hover:text-ink"
                          >
                            <Edit2 className="h-3 w-3" strokeWidth={1.5} />
                            Edit Title
                          </button>
                        </div>
                      </div>

                      {editingMeta && (
                        <div className="no-print space-y-2 rounded-xl border border-strong bg-subtle/40 p-3.5">
                          <label className="block text-[11px] font-semibold uppercase tracking-wider text-ink-secondary">
                            Brief Title &amp; Summary
                          </label>
                          <input
                            type="text"
                            value={editTitleValue}
                            onChange={(e) => setEditTitleValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleSaveBriefMeta();
                              if (e.key === "Escape") setEditingMeta(false);
                            }}
                            placeholder="Project brief title..."
                            className="w-full rounded-lg border border-strong bg-surface px-3 py-1.5 text-sm font-medium text-ink focus-visible:ring-2 focus-visible:ring-accent"
                          />
                          <textarea
                            rows={2}
                            value={editSummaryValue}
                            onChange={(e) => setEditSummaryValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") setEditingMeta(false);
                            }}
                            placeholder="Short confirmed brief summary..."
                            className="w-full rounded-lg border border-strong bg-surface px-3 py-1.5 text-xs text-ink focus-visible:ring-2 focus-visible:ring-accent"
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={handleSaveBriefMeta}
                              className="tactile-btn rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90"
                            >
                              Save Brief Header
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingMeta(false)}
                              className="tactile-btn rounded-lg border border-hairline px-3 py-1.5 text-xs text-ink-secondary hover:bg-subtle"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="space-y-2.5">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-secondary">
                          Draft Brief Specifications
                        </h3>
                        {compiledBrief.items.map((item) => {
                          const isEditing = editingItemId === item.id;
                          return (
                            <div
                              key={item.id}
                              className="rounded-xl border border-hairline bg-surface p-4"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs font-semibold text-ink">
                                  {PILLAR_META[item.pillar].label}: {item.label}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <EvidenceBadge status={item.status} />
                                  {!isEditing && item.status === "user_confirmed" && (
                                    <button
                                      type="button"
                                      title="Reset back to To be confirmed"
                                      onClick={() => handleSaveOverride(item.id, "")}
                                      className="no-print tactile-btn inline-flex items-center gap-1 rounded-md border border-hairline px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                                    >
                                      <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                                      Reset
                                    </button>
                                  )}
                                  {!isEditing && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingItemId(item.id);
                                        setEditDraftValue(
                                          item.claim === "To be confirmed"
                                            ? ""
                                            : item.claim
                                        );
                                      }}
                                      className="no-print tactile-btn inline-flex items-center gap-1 rounded-md border border-hairline px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                                    >
                                      <Edit2 className="h-3 w-3" strokeWidth={1.5} />
                                      Edit
                                    </button>
                                  )}
                                </div>
                              </div>

                              {isEditing ? (
                                <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                                  <input
                                    type="text"
                                    value={editDraftValue}
                                    onChange={(e) =>
                                      setEditDraftValue(e.target.value)
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        handleSaveOverride(item.id);
                                      } else if (e.key === "Escape") {
                                        setEditingItemId(null);
                                      }
                                    }}
                                    placeholder="Enter confirmed specification (leave empty for To be confirmed)..."
                                    className="flex-1 rounded-lg border border-strong bg-subtle px-3 py-1.5 text-sm text-ink focus:bg-surface focus-visible:ring-2 focus-visible:ring-accent"
                                  />
                                  <div className="flex gap-2">
                                    <button
                                      type="button"
                                      onClick={() => handleSaveOverride(item.id)}
                                      className="tactile-btn rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90"
                                    >
                                      Save Override
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingItemId(null)}
                                      className="tactile-btn rounded-lg border border-hairline px-3 py-1.5 text-xs text-ink-secondary hover:bg-subtle"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <p
                                  className={`mt-2 text-sm ${
                                    item.status === "missing"
                                      ? "font-mono text-[var(--ev-missing-ink)]"
                                      : "text-ink"
                                  }`}
                                >
                                  {item.claim}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {(() => {
                        const checklist =
                          compiledBrief.checklist ??
                          buildDeliverablesChecklist(compiledBrief.items);
                        const readyCount = checklist.filter(
                          (c) => c.status === "confirmed" || c.status === "done"
                        ).length;
                        const blockedCount = checklist.filter(
                          (c) => c.status === "blocked"
                        ).length;
                        return (
                          <div className="space-y-2.5 border-t border-hairline pt-4">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <ListChecks
                                  className="h-4 w-4 text-ink-secondary"
                                  strokeWidth={1.6}
                                />
                                <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-secondary">
                                  Editable Deliverables Checklist
                                </h3>
                              </div>
                              <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
                                <span className="rounded bg-[var(--ev-confirmed-bg)] px-2 py-0.5 text-[var(--ev-confirmed-ink)]">
                                  {readyCount} Ready
                                </span>
                                <span className="rounded bg-[var(--ev-unclear-bg)] px-2 py-0.5 text-[var(--ev-unclear-ink)]">
                                  {blockedCount} Blocked
                                </span>
                              </div>
                            </div>

                            <div className="no-print flex items-center gap-2">
                              <input
                                type="text"
                                value={newChecklistText}
                                onChange={(e) => setNewChecklistText(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && newChecklistText.trim()) {
                                    e.preventDefault();
                                    const updated = addCustomChecklistItem(
                                      compiledBrief,
                                      newChecklistText
                                    );
                                    setCompiledBrief(updated);
                                    persistDraft(rawText, updated);
                                    setNewChecklistText("");
                                  }
                                }}
                                placeholder="Add a confirmed deliverable or milestone item..."
                                className="flex-1 rounded-lg border border-strong bg-surface px-3 py-1.5 text-xs text-ink focus-visible:ring-2 focus-visible:ring-accent"
                              />
                              <button
                                type="button"
                                disabled={!newChecklistText.trim()}
                                onClick={() => {
                                  const updated = addCustomChecklistItem(
                                    compiledBrief,
                                    newChecklistText
                                  );
                                  setCompiledBrief(updated);
                                  persistDraft(rawText, updated);
                                  setNewChecklistText("");
                                }}
                                className="tactile-btn inline-flex items-center gap-1 rounded-lg border border-hairline bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:border-strong disabled:opacity-45"
                              >
                                <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
                                Add
                              </button>
                            </div>

                            <div className="space-y-2">
                              {checklist.map((chk) => {
                                const isDone = chk.status === "done";
                                const isEditingChk = editingChecklistId === chk.id;
                                return (
                                  <div
                                    key={chk.id}
                                    className="flex items-start gap-3 rounded-xl border border-hairline bg-surface p-3 transition hover:border-strong"
                                  >
                                    <div
                                      className="pt-0.5"
                                      title={
                                        chk.status === "blocked"
                                          ? "Resolve this specification first before marking complete"
                                          : undefined
                                      }
                                    >
                                      <Checkbox
                                        aria-label={`Mark deliverable ${chk.title}`}
                                        checked={isDone}
                                        disabled={chk.status === "blocked"}
                                        onCheckedChange={() => {
                                          if (chk.status === "blocked") return;
                                          const updated = toggleChecklistItemDone(
                                            compiledBrief,
                                            chk.id
                                          );
                                          setCompiledBrief(updated);
                                          persistDraft(rawText, updated);
                                        }}
                                      />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span
                                          className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                            chk.status === "done"
                                              ? "bg-[var(--ev-confirmed-bg)] text-[var(--ev-confirmed-ink)]"
                                              : chk.status === "confirmed"
                                                ? "bg-subtle text-ink-secondary"
                                                : "bg-[var(--ev-missing-bg)] text-[var(--ev-missing-ink)]"
                                          }`}
                                        >
                                          {chk.status === "done"
                                            ? "Completed"
                                            : chk.status === "confirmed"
                                              ? "Confirmed Deliverable"
                                              : "Blocked · To be confirmed"}
                                        </span>
                                        <div className="no-print flex items-center gap-1">
                                          {!isEditingChk && (
                                            <button
                                              type="button"
                                              aria-label="Edit checklist item"
                                              onClick={() => {
                                                setEditingChecklistId(chk.id);
                                                setEditChecklistValue(chk.title);
                                              }}
                                              className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
                                            >
                                              <Edit2 className="h-3 w-3" strokeWidth={1.5} />
                                            </button>
                                          )}
                                          {chk.isCustom && (
                                            <button
                                              type="button"
                                              aria-label="Delete custom checklist item"
                                              onClick={() => {
                                                const updated = removeCustomChecklistItem(
                                                  compiledBrief,
                                                  chk.id
                                                );
                                                setCompiledBrief(updated);
                                                persistDraft(rawText, updated);
                                              }}
                                              className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-[var(--ev-missing-ink)]"
                                            >
                                              <Trash2 className="h-3 w-3" strokeWidth={1.5} />
                                            </button>
                                          )}
                                        </div>
                                      </div>

                                      {isEditingChk ? (
                                        <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                                          <input
                                            type="text"
                                            value={editChecklistValue}
                                            onChange={(e) =>
                                              setEditChecklistValue(e.target.value)
                                            }
                                            onKeyDown={(e) => {
                                              if (e.key === "Enter") {
                                                e.preventDefault();
                                                const updated = updateChecklistItemTitle(
                                                  compiledBrief,
                                                  chk.id,
                                                  editChecklistValue
                                                );
                                                setCompiledBrief(updated);
                                                persistDraft(rawText, updated);
                                                setEditingChecklistId(null);
                                              } else if (e.key === "Escape") {
                                                setEditingChecklistId(null);
                                              }
                                            }}
                                            className="flex-1 rounded-lg border border-strong bg-subtle px-2.5 py-1 text-xs text-ink focus:bg-surface"
                                          />
                                          <div className="flex gap-1.5">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                const updated = updateChecklistItemTitle(
                                                  compiledBrief,
                                                  chk.id,
                                                  editChecklistValue
                                                );
                                                setCompiledBrief(updated);
                                                persistDraft(rawText, updated);
                                                setEditingChecklistId(null);
                                              }}
                                              className="tactile-btn rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-ink"
                                            >
                                              Save
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => setEditingChecklistId(null)}
                                              className="tactile-btn rounded-md border border-hairline px-2 py-1 text-[11px] text-ink-secondary"
                                            >
                                              Cancel
                                            </button>
                                          </div>
                                        </div>
                                      ) : (
                                        <p
                                          className={`mt-1 text-xs leading-relaxed ${
                                            isDone
                                              ? "line-through text-ink-muted"
                                              : "text-ink"
                                          }`}
                                        >
                                          {chk.title}
                                        </p>
                                      )}
                                      {chk.blockerNote && chk.status === "blocked" && (
                                        <p className="mt-1 text-[11px] text-ink-secondary">
                                          {chk.blockerNote}
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                    </Tabs.Content>

                    <Tabs.Content value="export" className="space-y-4 p-3.5 sm:space-y-5 sm:p-5 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
                      {(() => {
                        const exportOptions = getExportOptions(
                          compiledBrief,
                          selectedQuestionIds,
                          preferences.emailSignature
                        );
                        const primaryExport =
                          exportOptions.find(
                            (o) => o.id === preferences.defaultExportFormat
                          ) ?? exportOptions[0];
                        const secondaryExports = exportOptions.filter(
                          (o) => o.id !== primaryExport.id
                        );
                        return (
                          <div className="no-print flex flex-wrap items-center gap-2 border-b border-hairline pb-4">
                            <Button
                              type="button"
                              variant="prominent"
                              size="small"
                              tint="var(--accent-primary)"
                              onClick={() =>
                                handleCopy(
                                  primaryExport.id,
                                  primaryExport.content
                                )
                              }
                            >
                              {copiedTarget === primaryExport.id ? (
                                <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                              ) : (
                                <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                              )}
                              <span>
                                {copiedTarget === primaryExport.id
                                  ? primaryExport.copiedLabel
                                  : primaryExport.label}
                              </span>
                            </Button>

                            {secondaryExports.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => handleCopy(opt.id, opt.content)}
                                className="tactile-btn inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                {copiedTarget === opt.id
                                  ? opt.copiedLabel
                                  : opt.label}
                              </button>
                            ))}

                            <button
                              type="button"
                              onClick={() => {
                                const md = formatMarkdownBrief(compiledBrief);
                                const blob = new Blob([md], {
                                  type: "text/markdown;charset=utf-8",
                                });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement("a");
                                a.href = url;
                                a.download = `${
                                  compiledBrief.projectTitle
                                    .toLowerCase()
                                    .replace(/[^a-z0-9]+/g, "-")
                                    .replace(/(^-|-$)/g, "") || "brief"
                                }.md`;
                                a.click();
                                URL.revokeObjectURL(url);
                              }}
                              className="tactile-btn inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-surface px-3 py-2 text-xs font-medium text-ink hover:border-strong focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                              Download .md
                            </button>

                            <button
                              type="button"
                              onClick={() => window.print()}
                              className="tactile-btn ml-auto inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-subtle px-3 py-2 text-xs font-medium text-ink-secondary hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              <Printer className="h-3.5 w-3.5" strokeWidth={1.5} />
                              Print / PDF
                            </button>
                          </div>
                        );
                      })()}

                      <div className="no-print flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
                        <span>
                          {selectedQuestionIds.size} of{" "}
                          {compiledBrief.questions.length} questions selected for
                          client handoff
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              const next = new Set(
                                compiledBrief.questions.map((q) => q.id)
                              );
                              setSelectedQuestionIds(next);
                              persistDraft(rawText, compiledBrief, next);
                            }}
                            className="font-medium text-ink hover:underline"
                          >
                            Select All
                          </button>
                          <span aria-hidden="true" className="text-ink-muted">
                            ·
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const next = new Set<string>();
                              setSelectedQuestionIds(next);
                              persistDraft(rawText, compiledBrief, next);
                            }}
                            className="font-medium text-ink-muted hover:text-ink hover:underline"
                          >
                            Deselect All
                          </button>
                        </div>
                      </div>

                      <div className="no-print flex flex-wrap items-center gap-2 rounded-xl border border-hairline bg-subtle/40 p-3">
                        <select
                          aria-label="Custom question priority"
                          value={customQuestionPriority}
                          onChange={(e) =>
                            setCustomQuestionPriority(
                              e.target.value as "P0" | "P1"
                            )
                          }
                          className="rounded-lg border border-strong bg-surface px-2.5 py-1.5 font-mono text-xs text-ink"
                        >
                          <option value="P0">P0</option>
                          <option value="P1">P1</option>
                        </select>
                        <input
                          type="text"
                          value={customQuestionText}
                          onChange={(e) => setCustomQuestionText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && customQuestionText.trim()) {
                              e.preventDefault();
                              const newQId = `q-custom-${Date.now()}`;
                              const nextBrief: CompiledBrief = {
                                ...compiledBrief,
                                questions: [
                                  ...compiledBrief.questions,
                                  {
                                    id: newQId,
                                    priority: customQuestionPriority,
                                    pillar: "deliverables",
                                    question: customQuestionText.trim(),
                                    rationale: "Added manually by studio.",
                                  },
                                ],
                              };
                              const nextSelected = new Set(selectedQuestionIds);
                              nextSelected.add(newQId);
                              setCompiledBrief(nextBrief);
                              setSelectedQuestionIds(nextSelected);
                              persistDraft(rawText, nextBrief, nextSelected);
                              setCustomQuestionText("");
                            }
                          }}
                          placeholder="Add a custom client clarification question..."
                          className="flex-1 rounded-lg border border-strong bg-surface px-3 py-1.5 text-xs text-ink"
                        />
                        <button
                          type="button"
                          disabled={!customQuestionText.trim()}
                          onClick={() => {
                            const newQId = `q-custom-${Date.now()}`;
                            const nextBrief: CompiledBrief = {
                              ...compiledBrief,
                              questions: [
                                ...compiledBrief.questions,
                                {
                                  id: newQId,
                                  priority: customQuestionPriority,
                                  pillar: "deliverables",
                                  question: customQuestionText.trim(),
                                  rationale: "Added manually by studio.",
                                },
                              ],
                            };
                            const nextSelected = new Set(selectedQuestionIds);
                            nextSelected.add(newQId);
                            setCompiledBrief(nextBrief);
                            setSelectedQuestionIds(nextSelected);
                            persistDraft(rawText, nextBrief, nextSelected);
                            setCustomQuestionText("");
                          }}
                          className="tactile-btn rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-45"
                        >
                          Add Question
                        </button>
                      </div>

                      {(["P0", "P1"] as const).map((priority) => {
                        const group = compiledBrief.questions.filter(
                          (q) => q.priority === priority
                        );
                        if (group.length === 0) return null;

                        return (
                          <div key={priority} className="space-y-2.5">
                            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-secondary">
                              {priority === "P0"
                                ? "P0: Quote Blockers"
                                : "P1: Alignment Clarifications"}
                            </h3>

                            {group.map((q) => {
                              const checked = selectedQuestionIds.has(q.id);
                              const isCustom = q.id.startsWith("q-custom-");
                              return (
                                <div
                                  key={q.id}
                                  className="flex items-start gap-3 rounded-xl border border-hairline bg-surface p-3.5 transition hover:border-strong"
                                >
                                  <div className="pt-0.5">
                                    <Checkbox
                                      aria-label={`Select question ${q.priority}`}
                                      checked={checked}
                                      onCheckedChange={(nextChecked) => {
                                        const next = new Set(selectedQuestionIds);
                                        if (nextChecked) next.add(q.id);
                                        else next.delete(q.id);
                                        setSelectedQuestionIds(next);
                                        persistDraft(rawText, compiledBrief, next);
                                      }}
                                    />
                                  </div>
                                  <div className="flex-1">
                                    <div className="flex items-center justify-between gap-2">
                                      <div className="flex items-center gap-2">
                                        <button
                                          type="button"
                                          title="Click to toggle priority between P0 and P1"
                                          onClick={() =>
                                            handleToggleQuestionPriority(
                                              q.id,
                                              q.priority
                                            )
                                          }
                                          className="rounded border border-hairline bg-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ink hover:border-strong"
                                        >
                                          {q.priority}
                                        </button>
                                        <span className="text-[11px] text-ink-muted">
                                          {PILLAR_META[q.pillar].label}
                                        </span>
                                      </div>
                                      <div className="no-print flex items-center gap-1">
                                        {editingQuestionId !== q.id && (
                                          <button
                                            type="button"
                                            aria-label="Edit question"
                                            onClick={() => {
                                              setEditingQuestionId(q.id);
                                              setEditQuestionValue(q.question);
                                            }}
                                            className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
                                          >
                                            <Edit2
                                              className="h-3.5 w-3.5"
                                              strokeWidth={1.5}
                                            />
                                          </button>
                                        )}
                                        {isCustom && (
                                          <button
                                            type="button"
                                            aria-label="Delete custom question"
                                            onClick={() => {
                                              const nextBrief: CompiledBrief = {
                                                ...compiledBrief,
                                                questions:
                                                  compiledBrief.questions.filter(
                                                    (item) => item.id !== q.id
                                                  ),
                                              };
                                              const nextSelected = new Set(selectedQuestionIds);
                                              nextSelected.delete(q.id);
                                              setCompiledBrief(nextBrief);
                                              setSelectedQuestionIds(nextSelected);
                                              persistDraft(rawText, nextBrief, nextSelected);
                                            }}
                                            className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-[var(--ev-missing-ink)]"
                                          >
                                            <Trash2
                                              className="h-3.5 w-3.5"
                                              strokeWidth={1.5}
                                            />
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                    {editingQuestionId === q.id ? (
                                      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                                        <input
                                          type="text"
                                          value={editQuestionValue}
                                          onChange={(e) =>
                                            setEditQuestionValue(e.target.value)
                                          }
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              e.preventDefault();
                                              handleSaveQuestionEdit(q.id);
                                            } else if (e.key === "Escape") {
                                              setEditingQuestionId(null);
                                            }
                                          }}
                                          className="flex-1 rounded-lg border border-strong bg-subtle px-2.5 py-1 text-xs text-ink focus:bg-surface"
                                        />
                                        <div className="flex gap-1.5">
                                          <button
                                            type="button"
                                            onClick={() =>
                                              handleSaveQuestionEdit(q.id)
                                            }
                                            className="tactile-btn rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-ink"
                                          >
                                            Save
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setEditingQuestionId(null)
                                            }
                                            className="tactile-btn rounded-md border border-hairline px-2 py-1 text-[11px] text-ink-secondary"
                                          >
                                            Cancel
                                          </button>
                                        </div>
                                      </div>
                                    ) : (
                                      <p className="mt-1 text-sm text-ink">
                                        {q.question}
                                      </p>
                                    )}
                                    <p className="mt-1 text-xs text-ink-secondary">
                                      {q.rationale}
                                    </p>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        );
                      })}
                    </Tabs.Content>
                  </Tabs.Root>
                  <div aria-hidden="true" className="h-24 shrink-0 lg:hidden" />
                </motion.div>
              )}
            </section>
          </div>
        </div>
      </main>

      <SettingsModal
        key={settingsOpen ? `settings-${settingsTab}` : "settings-closed"}
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        initialTab={settingsTab}
        preferences={preferences}
        onSavePreferences={(next) => {
          setPreferences(next);
          savePreferences(next);
        }}
        byokSettings={byokSettings}
        onSaveByok={saveByokSettings}
        savedDraftsCount={savedDrafts.length}
        onClearDrafts={async () => {
          // Abort & invalidate any in-flight audit so it cannot save a draft after clear
          if (auditAbortRef.current) {
            auditAbortRef.current.abort();
            auditAbortRef.current = null;
          }
          auditGenerationRef.current += 1;
          setIsAnalyzing(false);

          const clearDeleteGen = ++draftClearDeleteGenRef.current;
          try {
            await clearDraftsCoordinated();
            if (clearDeleteGen === draftClearDeleteGenRef.current) {
              setSavedDrafts([]);
            }
          } catch (err) {
            if (clearDeleteGen === draftClearDeleteGenRef.current) {
              setSavedDrafts(readDraftsSnapshot());
            }
            throw err;
          }
        }}
      />

      <ChatImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImportText={(imported) => {
          updateRawText(imported);
          setCompiledBrief(null);
          setIsEditingRaw(true);
        }}
      />

      <IntegrationsDialog
        open={integrationsOpen}
        onOpenChange={setIntegrationsOpen}
        brief={compiledBrief}
        selectedQuestionIds={selectedQuestionIds}
        preferences={preferences}
      />

      <ScopeDriftDialog
        open={scopeDriftOpen}
        onOpenChange={setScopeDriftOpen}
        baselineText={compiledBrief?.sourceText ?? rawText}
        projectTitle={compiledBrief?.projectTitle ?? "Client Brief"}
      />

      {/* Mobile Transparent Floating Split-Pill Dock */}
      <div className="no-print pointer-events-none absolute inset-x-0 bottom-0 z-30 mx-auto flex w-full max-w-md items-center justify-between gap-2 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/75 to-transparent px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-6 lg:hidden">
        <div className="pointer-events-auto min-w-0 shrink">
          <GlassSegmented
            aria-label="Mobile workspace view"
            value={mobilePane}
            onValueChange={(v) => setMobilePane(v as "source" | "audit")}
            height={36}
            options={[
              { value: "source", label: "Source" },
              { value: "audit", label: "Audit" },
            ]}
          />
        </div>

        <div className="pointer-events-auto shrink-0">
          {mobilePane === "audit" && compiledBrief ? (
            (() => {
              const exportOptions = getExportOptions(
                compiledBrief,
                selectedQuestionIds,
                preferences.emailSignature
              );
              const primary =
                exportOptions.find(
                  (o) => o.id === preferences.defaultExportFormat
                ) ?? exportOptions[0];
              return (
                <Button
                  type="button"
                  variant="prominent"
                  size="small"
                  tint="var(--accent-primary)"
                  onClick={() => handleCopy(primary.id, primary.content)}
                >
                  {copiedTarget === primary.id ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={1.5} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.5} />
                  )}
                  <span>
                    {copiedTarget === primary.id ? "Copied" : primary.shortLabel}
                  </span>
                </Button>
              );
            })()
          ) : (
            <Button
              type="button"
              variant="prominent"
              size="small"
              tint="var(--accent-primary)"
              disabled={isAnalyzing || !rawText.trim()}
              onClick={runAudit}
            >
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{isAnalyzing ? "Auditing" : "Audit"}</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
