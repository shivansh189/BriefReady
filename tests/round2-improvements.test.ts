import { describe, expect, it, vi } from "vitest";
import {
  STORAGE_DRAFTS_KEY,
  STORAGE_DRAFT_ITEM_PREFIX,
  clearDraftsCoordinated,
  createSavedDraftEntry,
  readDraftsSnapshot,
  saveDraftCoordinated,
} from "@/domain/draft-storage";
import {
  formatEditableBriefAndChecklist,
  formatMarkdownBrief,
} from "@/domain/exporters";
import { PILLAR_KEYS } from "@/domain/schemas";
import {
  buildShareHash,
  parseShareHash,
  scrubBriefForSharing,
} from "@/domain/share-link";
import {
  addCustomChecklistItem,
  applyManualOverride,
  buildDeliverablesChecklist,
  buildOfflineDeterministicBrief,
  compileHybridBrief,
  removeCustomChecklistItem,
  toggleChecklistItemDone,
  updateBriefMetadata,
  updateChecklistItemTitle,
  updateClientQuestion,
} from "@/domain/verifier";
import {
  isAllowedAudioUpload,
  isValidAudioMagicBytes,
  isValidImageMagicBytes,
} from "@/server/media-safety";
import { checkEndpointRateLimit, extractClientIp } from "@/server/rate-limit";

const VALID_PILLARS = new Set<string>(PILLAR_KEYS);
const VALID_CHECKLIST_STATUSES = new Set<string>(["confirmed", "blocked", "done"]);

describe("Round 2 Deliverables Checklist, Inline Editors & Smart Questions", () => {
  it("builds a synchronized deliverables checklist, blocks unresolved items, allows unchecking legacy done items, and preserves edited titles", () => {
    const brief = buildOfflineDeterministicBrief(
      "Build a modern bakery website quickly."
    );
    const checklist = brief.checklist ?? buildDeliverablesChecklist(brief.items);
    expect(checklist.length).toBe(brief.items.length);

    const budgetItem = brief.items.find((i) => i.pillar === "constraints")!;
    const budgetChkBefore = checklist.find((c) => c.sourceItemId === budgetItem.id)!;
    expect(budgetChkBefore.status).toBe("blocked");

    // Blocked items cannot be marked as completed before their source requirement is resolved
    const blockedToggleAttempt = toggleChecklistItemDone(brief, budgetChkBefore.id);
    expect(
      blockedToggleAttempt.checklist?.find((c) => c.id === budgetChkBefore.id)?.status
    ).toBe("blocked");

    // Legacy snapshot with a done item on an unresolved source CAN still be unchecked back to blocked
    const legacyStuckBrief = {
      ...brief,
      checklist: checklist.map((c) =>
        c.id === budgetChkBefore.id ? { ...c, status: "done" as const } : c
      ),
    };
    const uncheckedLegacy = toggleChecklistItemDone(
      legacyStuckBrief,
      budgetChkBefore.id
    );
    expect(
      uncheckedLegacy.checklist?.find((c) => c.id === budgetChkBefore.id)?.status
    ).toBe("blocked");

    // Explicitly edit checklist title, then save a manual override on the linked spec
    const titleEdited = updateChecklistItemTitle(
      brief,
      budgetChkBefore.id,
      "Confirm signed budget ceiling"
    );
    const overridden = applyManualOverride(
      titleEdited,
      budgetItem.id,
      "INR 60,000 fixed"
    );
    const budgetChkAfter = (overridden.checklist ?? []).find(
      (c) => c.sourceItemId === budgetItem.id
    );
    expect(budgetChkAfter).toBeDefined();
    expect(budgetChkAfter?.status).toBe("confirmed");
    expect(budgetChkAfter?.title).toBe("Confirm signed budget ceiling");

    // Legacy draft without isTitleEdited flag preserves its non-default edited title on override
    const legacyEditedBrief = {
      ...brief,
      checklist: checklist.map((c) =>
        c.id === budgetChkBefore.id
          ? {
              ...c,
              title: "Legacy custom budget checklist title",
              isTitleEdited: undefined,
            }
          : c
      ),
    };
    const legacyOverridden = applyManualOverride(
      legacyEditedBrief,
      budgetItem.id,
      "INR 50,000 fixed"
    );
    expect(
      (legacyOverridden.checklist ?? []).find((c) => c.id === budgetChkBefore.id)
        ?.title
    ).toBe("Legacy custom budget checklist title");

    // Now that the item is confirmed, it can be toggled to done
    const markedDone = toggleChecklistItemDone(overridden, budgetChkAfter!.id);
    expect(
      markedDone.checklist?.find((c) => c.id === budgetChkAfter!.id)?.status
    ).toBe("done");

    // Resetting the override back to empty reverts the checklist item to blocked
    const reset = applyManualOverride(markedDone, budgetItem.id, "");
    const budgetChkReset = reset.checklist?.find(
      (c) => c.sourceItemId === budgetItem.id
    );
    expect(budgetChkReset?.status).toBe("blocked");
  });

  it("supports adding, editing, toggling done, and removing custom deliverables checklist items", () => {
    let brief = buildOfflineDeterministicBrief("Need a 5-page website.");
    const initialLen = brief.checklist?.length ?? 0;

    brief = addCustomChecklistItem(brief, "Deploy staging build on Vercel");
    expect(brief.checklist?.length).toBe(initialLen + 1);
    const added = brief.checklist![brief.checklist!.length - 1];
    expect(added.isCustom).toBe(true);
    expect(added.status).toBe("confirmed");

    brief = updateChecklistItemTitle(
      brief,
      added.id,
      "Deploy staging & production on Vercel"
    );
    expect(brief.checklist?.find((c) => c.id === added.id)?.title).toBe(
      "Deploy staging & production on Vercel"
    );

    brief = toggleChecklistItemDone(brief, added.id);
    expect(brief.checklist?.find((c) => c.id === added.id)?.status).toBe("done");

    brief = toggleChecklistItemDone(brief, added.id);
    expect(brief.checklist?.find((c) => c.id === added.id)?.status).toBe(
      "confirmed"
    );

    brief = removeCustomChecklistItem(brief, added.id);
    expect(brief.checklist?.length).toBe(initialLen);
    expect(brief.checklist?.some((c) => c.id === added.id)).toBe(false);
  });

  it("edits brief title, summary, question text, and P0/P1 priority cleanly", () => {
    let brief = buildOfflineDeterministicBrief("Build a modern bakery website quickly.");
    brief = updateBriefMetadata(brief, {
      projectTitle: "Artisan Bakery Storefront",
      summary: "Confirmed scope for initial bakery launch.",
    });
    expect(brief.projectTitle).toBe("Artisan Bakery Storefront");
    expect(brief.summary).toBe("Confirmed scope for initial bakery launch.");

    const firstQ = brief.questions[0];
    const nextPriority = firstQ.priority === "P0" ? "P1" : "P0";
    brief = updateClientQuestion(brief, firstQ.id, {
      question: "Which exact pages do you want in v1?",
      priority: nextPriority,
    });
    const updatedQ = brief.questions.find((q) => q.id === firstQ.id)!;
    expect(updatedQ.question).toBe("Which exact pages do you want in v1?");
    expect(updatedQ.priority).toBe(nextPriority);
  });

  it("includes actual checklist entries with statuses in exports and distinguishes overridden vs unoverridden quotes", () => {
    let brief = buildOfflineDeterministicBrief(
      "Need a 5-page bakery website with Razorpay by 15/01/2027."
    );
    const deliverableItem = brief.items.find((i) => i.pillar === "deliverables")!;
    const deadlineItem = brief.items.find((i) => i.pillar === "exact_deadline")!;
    expect(deliverableItem.verbatimQuote).toBeTruthy();
    expect(deadlineItem.verbatimQuote).toBe("15/01/2027");

    brief = applyManualOverride(
      brief,
      deliverableItem.id,
      "5-page bakery website (Home, Menu, Order, About, Contact)"
    );

    const firstConfirmedChk = brief.checklist!.find(
      (c) => c.sourceItemId === deliverableItem.id
    )!;
    const firstBlockedChk = brief.checklist!.find((c) => c.status === "blocked")!;

    const md = formatMarkdownBrief(brief);
    expect(md).toContain("## Deliverables Checklist");
    expect(md).toContain(`- [ ] ${firstConfirmedChk.title} _(Confirmed)_`);
    expect(md).toContain(
      `- [ ] ${firstBlockedChk.title} _(Blocked - To be confirmed)_`
    );
    // Overridden deliverable quote gets the explicit original-source label
    expect(md).toContain(
      `  - Original source quote (before manual override): \`"${deliverableItem.verbatimQuote}"\``
    );
    // Unoverridden deadline item retains the ordinary Receipt label
    expect(md).toContain(`  - Receipt: \`"${deadlineItem.verbatimQuote}"\``);

    const plain = formatEditableBriefAndChecklist(brief);
    expect(plain).toContain("PROJECT BRIEF:");
    expect(plain).toContain("DELIVERABLES CHECKLIST:");
    expect(plain).toContain(`[ ] ${firstConfirmedChk.title} (Ready)`);
    expect(plain).toContain(
      `[ ] ${firstBlockedChk.title} (Blocked: To be confirmed)`
    );
    expect(plain).toContain(
      `  Original source quote (before manual override): "${deliverableItem.verbatimQuote}"`
    );
    expect(plain).toContain(`  Client quote: "${deadlineItem.verbatimQuote}"`);
    expect(plain).not.toContain(
      `  Client quote: "${deliverableItem.verbatimQuote}"`
    );
  });

  it("skips redundant questions for confirmed pillars and ignores unrelated page counts across sentences or semicolons", () => {
    const completePrompt =
      "Build a website with 5 pages. Client will provide all copy and photos. Launch on 15/01/2027. Fixed budget ₹80,000. Done after 2 revision rounds and sign-off.";
    const brief = buildOfflineDeterministicBrief(completePrompt);

    const deliverables = brief.items.find((i) => i.pillar === "deliverables");
    const ownership = brief.items.find((i) => i.pillar === "content_ownership");
    const deadline = brief.items.find((i) => i.pillar === "exact_deadline");
    const budget = brief.items.find((i) => i.pillar === "constraints");
    const dod = brief.items.find((i) => i.pillar === "definition_of_done");

    expect(deliverables?.status).toBe("confirmed");
    expect(ownership?.status).toBe("confirmed");
    expect(deadline?.status).toBe("confirmed");
    expect(deadline?.verbatimQuote).toBe("15/01/2027");
    expect(budget?.status).toBe("confirmed");
    expect(dod?.status).toBe("confirmed");

    // Direct count modifiers like "exactly 5 pages" should also confirm the deliverable
    const exactModifierBrief = buildOfflineDeterministicBrief(
      "Build a website with exactly 5 pages."
    );
    const exactDeliv = exactModifierBrief.items.find(
      (i) => i.pillar === "deliverables"
    );
    expect(exactDeliv?.status).toBe("confirmed");
    expect(exactDeliv?.claim).toContain("5 pages");

    // Bounded or approximate counts (leading, trailing, or range) must preserve the modifier and stay unclear
    for (const [boundedPrompt, expectedPhrase] of [
      ["Build a website with up to 5 pages.", "up to 5 pages"],
      ["Build a website with at least 5 pages.", "at least 5 pages"],
      ["Build a website with 5 pages minimum.", "5 pages minimum"],
      ["Build a website with 5 pages max.", "5 pages max"],
      ["Build a website with 5 pages or more.", "5 pages or more"],
      ["Build a website with 5+ pages.", "5+ pages"],
      ["Build an up to 5-page website.", "up to 5-page"],
      ["Build a 5-page website minimum.", "5-page minimum"],
      ["Build a website with 5-8 pages.", "5-8 pages"],
    ] as const) {
      const boundedBrief = buildOfflineDeterministicBrief(boundedPrompt);
      const boundedDeliv = boundedBrief.items.find(
        (i) => i.pillar === "deliverables"
      );
      expect(boundedDeliv?.status).toBe("unclear");
      expect(boundedDeliv?.claim.toLowerCase()).toContain(expectedPhrase);
    }

    expect(brief.questions.some((q) => q.pillar === "exact_deadline")).toBe(false);
    expect(brief.questions.some((q) => q.pillar === "constraints")).toBe(false);
    expect(brief.questions.some((q) => q.pillar === "definition_of_done")).toBe(false);

    // Unrelated page count across a period or semicolon must NOT confirm the website deliverable
    for (const unrelatedPrompt of [
      "Our printed brochure has 12 pages. We also need a bakery website.",
      "Brochure has 12 pages; need a bakery website",
      "Brochure of 12 pages, and a bakery website",
    ]) {
      const unrelatedBrief = buildOfflineDeterministicBrief(unrelatedPrompt);
      const unrelatedDeliv = unrelatedBrief.items.find(
        (i) => i.pillar === "deliverables"
      );
      expect(unrelatedDeliv?.status).toBe("unclear");
      expect(unrelatedDeliv?.claim).not.toContain("12 pages");
    }
  });

  it("prepends P0 contradiction questions first in both offline and hybrid briefs", () => {
    const sourceText =
      "Keep it a minimal 1-page site but build a multi-vendor marketplace by Friday. Fixed budget ₹40,000.";
    const offline = buildOfflineDeterministicBrief(sourceText);
    expect(offline.contradictions.length).toBeGreaterThanOrEqual(1);
    expect(offline.questions[0]?.priority).toBe("P0");
    expect(offline.questions[0]?.id.startsWith("q-contradiction-")).toBe(true);

    const hybrid = compileHybridBrief({
      sourceText,
      providerLabel: "Gemini Test",
      extraction: {
        projectTitle: "Marketplace Site",
        summary: "Summary",
        items: [
          {
            id: "ai-budget",
            pillar: "constraints",
            label: "Budget",
            claim: "₹40,000 fixed",
            status: "confirmed",
            verbatimQuote: "₹40,000",
            riskNote: null,
          },
        ],
        questions: [
          {
            id: "ai-q-constraints",
            priority: "P1",
            pillar: "constraints",
            question: "Does the budget include GST?",
            rationale: "Clarify taxes.",
          },
        ],
      },
    });
    expect(hybrid.questions[0]?.id.startsWith("q-contradiction-")).toBe(true);
    expect(hybrid.questions[0]?.priority).toBe("P0");
  });
});

describe("Round 2 Privacy, Share-Link Integrity & Media Security Guards", () => {
  it("scrubs PII across IDs, labels, contradiction details, and maps spans accurately through decoded #brief= links", () => {
    const raw =
      "Contact founder@secretbakery.in or +91 98765 43210.\naddress: 14 MG Road, Bengaluru\nBuild a minimal 1-page site with a multi-vendor marketplace by Friday.";
    const brief = buildOfflineDeterministicBrief(raw);
    brief.items[0].id = "item-founder@secretbakery.in";
    brief.items[0].label = "Brief for founder@secretbakery.in";
    brief.providerLabel = "Custom Proxy (founder@secretbakery.in)";
    brief.checklist = buildDeliverablesChecklist(brief.items);
    brief.contradictions[0].title = "Conflict for +91 98765 43210";
    brief.contradictions[0].description =
      "See details at founder@secretbakery.in";

    const scrubbed = scrubBriefForSharing(brief);
    expect(scrubbed.items[0].id).not.toContain("founder@secretbakery.in");
    expect(scrubbed.providerLabel).not.toContain("founder@secretbakery.in");
    expect(scrubbed.checklist?.[0].id).not.toContain("founder@secretbakery.in");
    expect(scrubbed.checklist?.[0].sourceItemId).not.toContain(
      "founder@secretbakery.in"
    );

    const hash = buildShareHash(brief, { scrubPii: true });
    const decoded = parseShareHash(hash);
    expect(decoded).not.toBeNull();

    // Verify the decoded share-link snapshot itself contains ZERO leaked PII in any field
    const decodedJson = JSON.stringify(decoded);
    expect(decodedJson).not.toContain("founder@secretbakery.in");
    expect(decodedJson).not.toContain("98765");
    expect(decodedJson).not.toContain("14 MG Road");
    expect(decoded?.sourceText).toContain("[EMAIL_1]");
    expect(decoded?.providerLabel).toContain("[EMAIL_1]");
    expect(decoded?.items[0].label).toContain("[EMAIL_1]");
    expect(decoded?.contradictions[0].title).toContain("[PHONE_1]");
    expect(decoded?.contradictions[0].description).toContain("[EMAIL_1]");

    // Contradiction spans mapped directly through source-masking offsets point to exact substrings
    const c = decoded!.contradictions[0];
    expect(
      decoded!.sourceText.slice(c.spanA.start, c.spanA.end).toLowerCase()
    ).toBe(c.quoteA.toLowerCase());
    expect(
      decoded!.sourceText.slice(c.spanB.start, c.spanB.end).toLowerCase()
    ).toBe(c.quoteB.toLowerCase());
  });

  it("sanitizes malformed checklist entries, resets done on unresolved items, and rejects crafted links with invalid items", () => {
    const base = buildOfflineDeterministicBrief("Need a 5-page bakery website.");
    const unresolvedItem = base.items.find((i) => i.status === "missing")!;
    const encodeSnapshot = (snap: unknown) => {
      const encoded = Buffer.from(JSON.stringify(snap), "utf8")
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      return `#brief=${encoded}`;
    };

    // 1. Malformed checklist entries + forged done status on unresolved item
    const corruptedChecklistHash = encodeSnapshot({
      version: 1,
      projectTitle: base.projectTitle,
      summary: base.summary,
      readinessScore: base.readinessScore,
      providerLabel: base.providerLabel,
      sourceText: base.sourceText,
      items: base.items,
      checklist: [
        null,
        { id: 123, title: "Bad id" },
        { id: "bad-pillar", pillar: "unknown", title: "Bad pillar", status: "done" },
        { id: "bad-status", pillar: "deliverables", title: "Bad status", status: "invalid" },
        {
          id: "forged-done",
          pillar: unresolvedItem.pillar,
          title: "Forged completed item",
          status: "done",
          blockerNote: null,
          sourceItemId: unresolvedItem.id,
        },
        {
          id: "forged-unlinked-done",
          pillar: "deliverables",
          title: "Unlinked non-custom done item",
          status: "done",
          blockerNote: null,
          sourceItemId: null,
          isCustom: false,
        },
      ],
      contradictions: [],
      questions: base.questions,
      pillars: base.pillars,
      lexicalMatches: [],
      downgradedHallucinations: 0,
    });

    const parsed = parseShareHash(corruptedChecklistHash);
    expect(parsed).not.toBeNull();
    expect(parsed?.checklist?.some((c) => c.id === "bad-status")).toBe(false);
    expect(parsed?.checklist?.some((c) => c.id === "bad-pillar")).toBe(false);
    expect(
      parsed?.checklist?.every(
        (c) =>
          VALID_PILLARS.has(c.pillar) && VALID_CHECKLIST_STATUSES.has(c.status)
      )
    ).toBe(true);
    // Forged done status linked to an unresolved or missing source item must be forced back to blocked
    expect(
      parsed?.checklist?.find((c) => c.id === "forged-done")?.status
    ).toBe("blocked");
    expect(
      parsed?.checklist?.find((c) => c.id === "forged-unlinked-done")?.status
    ).toBe("blocked");

    // 2. Crafted link with invalid item pillar must be rejected completely (null)
    const craftedInvalidItemHash = encodeSnapshot({
      version: 1,
      projectTitle: base.projectTitle,
      summary: base.summary,
      readinessScore: base.readinessScore,
      providerLabel: "Shared",
      sourceText: base.sourceText,
      items: [
        {
          id: "evil-1",
          pillar: "nonexistent_pillar",
          label: "Bad",
          claim: "Bad",
          status: "confirmed",
          verbatimQuote: null,
          quoteSpan: null,
          riskNote: null,
          downgradedFromAi: false,
        },
      ],
      contradictions: [],
      questions: base.questions,
      pillars: base.pillars,
      lexicalMatches: [],
      downgradedHallucinations: 0,
    });
    expect(parseShareHash(craftedInvalidItemHash)).toBeNull();

    // 3. Duplicate item IDs, duplicate question IDs, malformed contradictions, mismatched contradiction spans, and impossible pillar scores must all be rejected (null)
    const dupItemsHash = encodeSnapshot({
      version: 1,
      projectTitle: base.projectTitle,
      summary: base.summary,
      readinessScore: base.readinessScore,
      providerLabel: "Shared",
      sourceText: base.sourceText,
      items: [base.items[0], { ...base.items[0] }],
      contradictions: [],
      questions: base.questions,
      pillars: base.pillars,
      lexicalMatches: [],
      downgradedHallucinations: 0,
    });
    expect(parseShareHash(dupItemsHash)).toBeNull();

    const badContradictionSpanHash = encodeSnapshot({
      version: 1,
      projectTitle: base.projectTitle,
      summary: base.summary,
      readinessScore: base.readinessScore,
      providerLabel: "Shared",
      sourceText: base.sourceText,
      items: base.items,
      contradictions: [
        {
          id: "c1",
          title: "Forged",
          description: "Points to wrong text",
          quoteA: "nonexistent quote",
          spanA: { start: 0, end: 4 },
          quoteB: "bakery",
          spanB: { start: 0, end: 0 },
        },
      ],
      questions: base.questions,
      pillars: base.pillars,
      lexicalMatches: [],
      downgradedHallucinations: 0,
    });
    expect(parseShareHash(badContradictionSpanHash)).toBeNull();

    // readinessScore matches the clamped sum (100) so rejection depends specifically on earned > weight
    const impossiblePillarHash = encodeSnapshot({
      version: 1,
      projectTitle: base.projectTitle,
      summary: base.summary,
      readinessScore: 100,
      providerLabel: "Shared",
      sourceText: base.sourceText,
      items: base.items,
      contradictions: [],
      questions: base.questions,
      pillars: base.pillars.map((p, i) =>
        i === 0 ? { ...p, earned: 999 } : p
      ),
      lexicalMatches: [],
      downgradedHallucinations: 0,
    });
    expect(parseShareHash(impossiblePillarHash)).toBeNull();

    // Partial pillar arrays omitting required pillars must be rejected even if totals match
    const subsetPillars = base.pillars.slice(0, 3);
    const subsetEarned = subsetPillars.reduce((sum, p) => sum + p.earned, 0);
    const partialPillarsHash = encodeSnapshot({
      version: 1,
      projectTitle: base.projectTitle,
      summary: base.summary,
      readinessScore: subsetEarned,
      providerLabel: "Shared",
      sourceText: base.sourceText,
      items: base.items,
      contradictions: [],
      questions: base.questions,
      pillars: subsetPillars,
      lexicalMatches: [],
      downgradedHallucinations: 0,
    });
    expect(parseShareHash(partialPillarsHash)).toBeNull();
  });

  it("validates PNG, JPEG, GIF, and WebP magic bytes and rejects spoofed image uploads", () => {
    const validPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const validJpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    const validWebp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);
    const spoofedHtml = new TextEncoder().encode("<html><script>alert(1)</script></html>");

    expect(isValidImageMagicBytes(validPng, "image/png")).toBe(true);
    expect(isValidImageMagicBytes(validJpeg, "image/jpeg")).toBe(true);
    expect(isValidImageMagicBytes(validWebp, "image/webp")).toBe(true);
    expect(isValidImageMagicBytes(spoofedHtml, "image/png")).toBe(false);
    expect(isValidImageMagicBytes(validPng, "image/jpeg")).toBe(false);
  });

  it("requires extension, MIME type, and audio magic bytes to match the exact same format", () => {
    const id3Mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]);
    const wavHeader = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    const oggHeader = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
    const spoofedScript = new TextEncoder().encode("console.log('not audio')");

    expect(isAllowedAudioUpload("voice.mp3", "audio/mpeg")).toBe(true);
    expect(isAllowedAudioUpload("voice.wav", "audio/mpeg")).toBe(false);
    expect(isAllowedAudioUpload("payload.html", "audio/mpeg")).toBe(false);
    expect(isAllowedAudioUpload("payload.exe", "application/octet-stream")).toBe(false);

    expect(isValidAudioMagicBytes(id3Mp3, "voice.mp3", "audio/mpeg")).toBe(true);
    expect(isValidAudioMagicBytes(wavHeader, "note.wav", "audio/wav")).toBe(true);
    expect(isValidAudioMagicBytes(oggHeader, "note.ogg", "application/octet-stream")).toBe(true);
    // Reject mismatched audio formats (WAV bytes with .mp3 extension or audio/mpeg MIME)
    expect(isValidAudioMagicBytes(wavHeader, "voice.mp3", "audio/mpeg")).toBe(false);
    expect(isValidAudioMagicBytes(wavHeader, "voice.mp3", "audio/wav")).toBe(false);
    expect(isValidAudioMagicBytes(id3Mp3, "note.wav", "audio/mpeg")).toBe(false);
    expect(isValidAudioMagicBytes(spoofedScript, "voice.mp3", "audio/mpeg")).toBe(false);
    expect(isValidAudioMagicBytes(id3Mp3, "evil.exe", "audio/mpeg")).toBe(false);
  });

  it("only trusts ingress headers explicitly guaranteed by the deployment and ignores spoofed x-real-ip", async () => {
    const vercelHeaders = new Headers({
      "x-real-ip": "1.2.3.4",
      "x-forwarded-for": "5.6.7.8, 203.0.113.10",
      "x-vercel-forwarded-for": "198.51.100.42",
    });
    expect(extractClientIp(vercelHeaders, { vercel: true })).toBe("198.51.100.42");

    // With valid spoofed x-real-ip and trusted reverse proxy, rightmost x-forwarded-for wins
    const proxyHeaders = new Headers({
      "x-real-ip": "1.2.3.4",
      "x-forwarded-for": "9.9.9.9, 203.0.113.25",
    });
    expect(extractClientIp(proxyHeaders, { trustProxy: true })).toBe("203.0.113.25");

    // Without trusted ingress or proxy configured, spoofed platform & x-real-ip headers are ignored
    const directHeaders = new Headers({
      "x-real-ip": "1.2.3.4",
      "x-vercel-forwarded-for": "198.51.100.42",
      "cf-connecting-ip": "198.51.100.99",
      "x-forwarded-for": "9.9.9.9, 203.0.113.25",
    });
    expect(extractClientIp(directHeaders, {})).toBe("anonymous");

    // Without trusted ingress in production, rate-limited endpoints fail closed (even with spoofed localhost host)
    const spoofedProdHeaders = new Headers({
      host: "localhost:3000",
      "x-real-ip": "1.2.3.4",
      "x-vercel-forwarded-for": "198.51.100.42",
    });
    const prodUntrusted = await checkEndpointRateLimit(
      spoofedProdHeaders,
      "test-prod-untrusted",
      5,
      60_000,
      { trustConfig: {}, isProduction: true }
    );
    expect(prodUntrusted.allowed).toBe(false);

    // Spoofed Host: localhost on a non-production staging server without explicit local-dev config MUST fail closed
    const spoofedStagingHeaders = new Headers({ host: "localhost:3000" });
    const stagingUntrusted = await checkEndpointRateLimit(
      spoofedStagingHeaders,
      "test-staging-untrusted",
      5,
      60_000,
      { trustConfig: {}, isProduction: false, allowUntrustedLocalDev: false }
    );
    expect(stagingUntrusted.allowed).toBe(false);

    // Explicitly configured local development enforces the local memory rate limit without trusting Host
    const local1 = await checkEndpointRateLimit(
      new Headers(),
      "test-local-dev",
      1,
      60_000,
      { trustConfig: {}, isProduction: false, allowUntrustedLocalDev: true }
    );
    const local2 = await checkEndpointRateLimit(
      new Headers(),
      "test-local-dev",
      1,
      60_000,
      { trustConfig: {}, isProduction: false, allowUntrustedLocalDev: true }
    );
    expect(local1.allowed).toBe(true);
    expect(local2.allowed).toBe(false);

    // Behind a trusted ingress, per-IP throttling enforces the exact limit
    const trusted1 = await checkEndpointRateLimit(vercelHeaders, "test-trusted-ip", 1, 60_000, {
      trustConfig: { vercel: true },
      isProduction: true,
    });
    const trusted2 = await checkEndpointRateLimit(vercelHeaders, "test-trusted-ip", 1, 60_000, {
      trustConfig: { vercel: true },
      isProduction: true,
    });
    expect(trusted1.allowed).toBe(true);
    expect(trusted2.allowed).toBe(false);
  });

  it("coordinates interleaved cross-tab saves, clears, deletes, legacy migration limits, and storage errors", async () => {
    const createMemoryStorage = (backing: Map<string, string>): Storage => ({
      get length() {
        return backing.size;
      },
      clear: () => backing.clear(),
      getItem: (key: string) => backing.get(key) ?? null,
      key: (index: number) => Array.from(backing.keys())[index] ?? null,
      removeItem: (key: string) => {
        backing.delete(key);
      },
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    });

    // Deterministic deferred-write test double: Tab A reads a frozen snapshot of
    // storage (the exact pre-write state before Tab B runs) and records its writes
    // into a buffer that is flushed AFTER Tab B completes, forcing true read/write
    // overlap between simulated tabs.
    const createDeferredWriteSession = (backing: Map<string, string>) => {
      const frozenReadView = new Map<string, string>(backing);
      const pendingOps: Array<
        | { type: "set"; key: string; value: string }
        | { type: "remove"; key: string }
      > = [];
      const storage: Storage = {
        get length() {
          return frozenReadView.size;
        },
        clear: () => {
          frozenReadView.clear();
        },
        getItem: (key: string) => frozenReadView.get(key) ?? null,
        key: (index: number) => Array.from(frozenReadView.keys())[index] ?? null,
        removeItem: (key: string) => {
          frozenReadView.delete(key);
          pendingOps.push({ type: "remove", key });
        },
        setItem: (key: string, value: string) => {
          frozenReadView.set(key, value);
          pendingOps.push({ type: "set", key, value });
        },
      };
      const flushToBacking = () => {
        for (const op of pendingOps) {
          if (op.type === "set") {
            backing.set(op.key, op.value);
          } else {
            backing.delete(op.key);
          }
        }
      };
      return { storage, flushToBacking };
    };

    const map = new Map<string, string>();
    const memoryStorage = createMemoryStorage(map);

    // Load two genuinely separate module instances (simulating two independent browser tabs)
    vi.resetModules();
    const tabA = await import("@/domain/draft-storage");
    vi.resetModules();
    const tabB = await import("@/domain/draft-storage");

    const briefA = buildOfflineDeterministicBrief("Need a bakery website.");
    const briefB = buildOfflineDeterministicBrief("Need a fitness mobile app.");
    const entryA = tabA.createSavedDraftEntry(
      "Need a bakery website.",
      briefA,
      undefined,
      memoryStorage
    );
    const entryB = tabB.createSavedDraftEntry(
      "Need a fitness mobile app.",
      briefB,
      undefined,
      memoryStorage
    );

    // 1. Forced-interleaving concurrent saves of DIFFERENT drafts: both Tab A and Tab B
    //    read the exact same empty pre-write state before either writes; Tab A's writes
    //    flush AFTER Tab B writes, yet both drafts survive.
    const diffSessionA = createDeferredWriteSession(map);
    await tabA.saveDraftCoordinated(entryA, diffSessionA.storage);
    await tabB.saveDraftCoordinated(entryB, memoryStorage);
    diffSessionA.flushToBacking();
    expect(readDraftsSnapshot(memoryStorage).length).toBe(2);

    // 2. Forced-interleaving concurrent saves of the SAME rawText: older Tab A reads
    //    pre-write state and flushes AFTER newer Tab B writes, yet Tab B's newer record wins.
    const olderSameText = {
      ...tabA.createSavedDraftEntry(
        "Need a bakery website.",
        { ...briefA, projectTitle: "Older Bakery Title" },
        undefined,
        memoryStorage
      ),
      updatedAtMs: Date.now() + 100,
    };
    const newerSameText = {
      ...tabB.createSavedDraftEntry(
        "Need a bakery website.",
        { ...briefA, projectTitle: "Newer Bakery Title" },
        undefined,
        memoryStorage
      ),
      updatedAtMs: olderSameText.updatedAtMs + 500,
    };
    const sameTextSessionA = createDeferredWriteSession(map);
    await tabA.saveDraftCoordinated(olderSameText, sameTextSessionA.storage);
    await tabB.saveDraftCoordinated(newerSameText, memoryStorage);
    sameTextSessionA.flushToBacking();
    const sameTextWinner = readDraftsSnapshot(memoryStorage).find(
      (d) => d.rawText === "Need a bakery website."
    );
    expect(sameTextWinner?.title).toBe("Newer Bakery Title");

    // 3. Forced-interleaving save vs clear: Tab A passes pre-write clear check and flushes
    //    its write AFTER Tab B clears storage, yet cleared drafts NEVER reappear.
    const staleMidClear = {
      ...tabA.createSavedDraftEntry(
        "Mid-clear stale draft",
        briefA,
        undefined,
        memoryStorage
      ),
      updatedAtMs: Date.now() + 60_000,
    };
    const clearRaceSessionA = createDeferredWriteSession(map);
    await tabA.saveDraftCoordinated(staleMidClear, clearRaceSessionA.storage);
    await tabB.clearDraftsCoordinated({}, memoryStorage);
    clearRaceSessionA.flushToBacking();
    expect(readDraftsSnapshot(memoryStorage).length).toBe(0);

    // 4. Legacy v1 drafts written by an older tab AFTER a v2 clear must NOT reappear
    const legacyPostClearDraft = createSavedDraftEntry(
      "Legacy draft after clear",
      briefA
    );
    memoryStorage.setItem(
      STORAGE_DRAFTS_KEY,
      JSON.stringify([legacyPostClearDraft])
    );
    expect(readDraftsSnapshot(memoryStorage).length).toBe(0);
    memoryStorage.removeItem(STORAGE_DRAFTS_KEY);

    // 5. Fresh save created AFTER clear succeeds even with the exact same millisecond timestamp
    const freshAfterClear = {
      ...tabB.createSavedDraftEntry(
        "Fresh draft after clear",
        briefB,
        undefined,
        memoryStorage
      ),
      updatedAtMs: staleMidClear.updatedAtMs,
    };
    await tabB.saveDraftCoordinated(freshAfterClear, memoryStorage);
    const afterClearList = readDraftsSnapshot(memoryStorage);
    expect(afterClearList.length).toBe(1);
    expect(afterClearList[0].rawText).toBe("Fresh draft after clear");
    const staleUiId = afterClearList[0].id;

    // 6. Deleting by rawText removes the current v2 record even when another tab
    //    re-saved the same rawText with a new id after this tab loaded its menu
    const reSavedByTabB = {
      ...tabB.createSavedDraftEntry(
        "Fresh draft after clear",
        briefB,
        undefined,
        memoryStorage
      ),
      updatedAtMs: freshAfterClear.updatedAtMs + 100,
    };
    await tabB.saveDraftCoordinated(reSavedByTabB, memoryStorage);
    expect(readDraftsSnapshot(memoryStorage)[0].id).not.toBe(staleUiId);
    await tabA.deleteDraftCoordinated(
      staleUiId,
      memoryStorage,
      "Fresh draft after clear"
    );
    expect(readDraftsSnapshot(memoryStorage).length).toBe(0);

    // 7. Forced-interleaving save vs delete: Tab A passes pre-write delete check and
    //    flushes its write AFTER Tab B deletes the draft, yet deleted draft NEVER reappears.
    const toBeDeleted = tabB.createSavedDraftEntry(
      "Mid-delete target",
      briefB,
      undefined,
      memoryStorage
    );
    await tabB.saveDraftCoordinated(toBeDeleted, memoryStorage);
    const staleMidDelete = tabA.createSavedDraftEntry(
      "Mid-delete target",
      briefB,
      undefined,
      memoryStorage
    );
    const deleteRaceSessionA = createDeferredWriteSession(map);
    await tabA.saveDraftCoordinated(staleMidDelete, deleteRaceSessionA.storage);
    await tabB.deleteDraftCoordinated(
      toBeDeleted.id,
      memoryStorage,
      toBeDeleted.rawText
    );
    deleteRaceSessionA.flushToBacking();
    expect(readDraftsSnapshot(memoryStorage).length).toBe(0);

    // 8. Combined 8-draft limit applies across legacy v1 and v2 together, and an
    //    older 9th v2 draft is evicted rather than staying hidden beyond the limit.
    const limitMap = new Map<string, string>();
    const limitStorage = createMemoryStorage(limitMap);
    const legacyFour = [1, 2, 3, 4].map((n) => ({
      ...createSavedDraftEntry(`Legacy draft ${n}`, briefA),
      updatedAtMs: 1000 + n,
    }));
    limitStorage.setItem(STORAGE_DRAFTS_KEY, JSON.stringify(legacyFour));

    for (let n = 1; n <= 6; n += 1) {
      const v2Draft = {
        ...createSavedDraftEntry(
          `V2 draft ${n}`,
          briefB,
          undefined,
          limitStorage
        ),
        updatedAtMs: 2000 + n,
      };
      await saveDraftCoordinated(v2Draft, limitStorage);
    }
    const storedLegacyAfterCap = JSON.parse(
      limitStorage.getItem(STORAGE_DRAFTS_KEY) ?? "[]"
    ) as Array<{ rawText: string }>;
    const storedV2KeysAfterCap = Array.from(limitMap.keys()).filter((k) =>
      k.startsWith(STORAGE_DRAFT_ITEM_PREFIX)
    );
    expect(storedV2KeysAfterCap.length).toBe(6);
    expect(storedLegacyAfterCap.length).toBe(2);
    expect(storedLegacyAfterCap.map((d) => d.rawText)).toEqual([
      "Legacy draft 3",
      "Legacy draft 4",
    ]);

    // Writing an older 9th v2 draft must evict it so no hidden 9th draft remains
    const olderNinth = {
      ...createSavedDraftEntry(
        "Very old ninth draft",
        briefA,
        undefined,
        limitStorage
      ),
      updatedAtMs: 500,
    };
    await saveDraftCoordinated(olderNinth, limitStorage);
    const v2KeysAfterNinth = Array.from(limitMap.keys()).filter((k) =>
      k.startsWith(STORAGE_DRAFT_ITEM_PREFIX)
    );
    expect(v2KeysAfterNinth.length).toBe(6);
    expect(
      readDraftsSnapshot(limitStorage).some(
        (d) => d.rawText === "Very old ninth draft"
      )
    ).toBe(false);

    // 9. When writing the filtered legacy array fails, unrelated legacy drafts remain intact
    const legacyFailMap = new Map<string, string>();
    const baseLegacyFail = createMemoryStorage(legacyFailMap);
    baseLegacyFail.setItem(
      STORAGE_DRAFTS_KEY,
      JSON.stringify([
        { ...createSavedDraftEntry("Migrated legacy", briefA), updatedAtMs: 1000 },
        { ...createSavedDraftEntry("Unrelated legacy", briefB), updatedAtMs: 1001 },
      ])
    );
    const legacySetFailsStorage: Storage = {
      ...baseLegacyFail,
      get length() {
        return legacyFailMap.size;
      },
      setItem: (key: string, value: string) => {
        if (key === STORAGE_DRAFTS_KEY) {
          throw new Error("QuotaExceededError");
        }
        legacyFailMap.set(key, value);
      },
    };
    await saveDraftCoordinated(
      createSavedDraftEntry(
        "Migrated legacy",
        briefA,
        undefined,
        legacySetFailsStorage
      ),
      legacySetFailsStorage
    );
    expect(legacyFailMap.get(STORAGE_DRAFTS_KEY)).toBeDefined();
    expect(legacyFailMap.get(STORAGE_DRAFTS_KEY)).toContain("Unrelated legacy");

    // 10. Storage errors during clear marker write or key removal propagate
    const failingMarkerStorage: Storage = {
      ...memoryStorage,
      get length() {
        return map.size;
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    await expect(
      clearDraftsCoordinated({}, failingMarkerStorage)
    ).rejects.toThrow("QuotaExceededError");

    // Seed one draft so removeItem is exercised during clear failure check
    await saveDraftCoordinated(
      createSavedDraftEntry("Seed before remove fail", briefA, undefined, memoryStorage),
      memoryStorage
    );
    const failingRemoveStorage: Storage = {
      ...memoryStorage,
      get length() {
        return map.size;
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    await expect(
      clearDraftsCoordinated({}, failingRemoveStorage)
    ).rejects.toThrow("SecurityError");
  });
});
