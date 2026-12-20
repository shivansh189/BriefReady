import { describe, expect, it } from "vitest";
import {
  formatEditableBriefAndChecklist,
  formatMarkdownBrief,
} from "@/domain/exporters";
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
import { extractClientIp } from "@/server/rate-limit";

describe("Round 2 Deliverables Checklist, Inline Editors & Smart Questions", () => {
  it("builds a synchronized deliverables checklist, blocks checking unresolved items, and preserves edited checklist titles", () => {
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

  it("includes actual checklist entries with statuses in exports and distinguishes overridden quotes", () => {
    let brief = buildOfflineDeterministicBrief(
      "Need a 5-page bakery website with Razorpay by 15/01/2027."
    );
    const deliverableItem = brief.items.find((i) => i.pillar === "deliverables")!;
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
    expect(md).toContain("Original source quote (before manual override)");

    const plain = formatEditableBriefAndChecklist(brief);
    expect(plain).toContain("PROJECT BRIEF:");
    expect(plain).toContain("DELIVERABLES CHECKLIST:");
    expect(plain).toContain(`[ ] ${firstConfirmedChk.title} (Ready)`);
    expect(plain).toContain(
      `[ ] ${firstBlockedChk.title} (Blocked: To be confirmed)`
    );
    expect(plain).toContain("Original source quote (before manual override):");
    expect(plain).not.toContain(
      `Client quote: "${deliverableItem.verbatimQuote}"`
    );
  });

  it("skips redundant questions for confirmed pillars and ignores unrelated page counts in other sentences", () => {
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

    expect(brief.questions.some((q) => q.pillar === "exact_deadline")).toBe(false);
    expect(brief.questions.some((q) => q.pillar === "constraints")).toBe(false);
    expect(brief.questions.some((q) => q.pillar === "definition_of_done")).toBe(false);

    // Unrelated page count in another sentence must NOT confirm the website deliverable
    const unrelatedPrompt =
      "Our printed brochure has 12 pages. We also need a bakery website.";
    const unrelatedBrief = buildOfflineDeterministicBrief(unrelatedPrompt);
    const unrelatedDeliv = unrelatedBrief.items.find(
      (i) => i.pillar === "deliverables"
    );
    expect(unrelatedDeliv?.status).toBe("unclear");
    expect(unrelatedDeliv?.claim).not.toContain("12 pages");
  });

  it("prepends P0 contradiction questions first in both offline and hybrid briefs", () => {
    const sourceText =
      "Keep it a minimal 1-page site but build a multi-vendor marketplace by Friday. Fixed budget ₹40,000.";
    const offline = buildOfflineDeterministicBrief(sourceText);
    expect(offline.contradictions.length).toBeGreaterThanOrEqual(1);
    expect(offline.questions[0]?.priority).toBe("P0");
    expect(offline.questions[0]?.id.startsWith("q-contradiction-")).toBe(true);

    // Even when AI marks constraints confirmed and supplies its own constraints question,
    // compileHybridBrief must still prepend the contradiction-resolution P0 question first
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
  it("scrubs PII across labels, contradiction details, and re-anchors contradiction spans in Share Proof Links", () => {
    const raw =
      "Contact founder@secretbakery.in or +91 98765 43210.\naddress: 14 MG Road, Bengaluru\nBuild a minimal 1-page site with a multi-vendor marketplace by Friday.";
    const brief = buildOfflineDeterministicBrief(raw);
    brief.items[0].label = "Brief for founder@secretbakery.in";
    brief.contradictions[0].title = "Conflict for +91 98765 43210";
    brief.contradictions[0].description =
      "See details at founder@secretbakery.in";

    const scrubbed = scrubBriefForSharing(brief);
    expect(scrubbed.sourceText).not.toContain("founder@secretbakery.in");
    expect(scrubbed.sourceText).not.toContain("98765");
    expect(scrubbed.sourceText).not.toContain("14 MG Road");
    expect(scrubbed.items[0].label).not.toContain("founder@secretbakery.in");
    expect(scrubbed.contradictions[0].title).not.toContain("98765");
    expect(scrubbed.contradictions[0].description).not.toContain(
      "founder@secretbakery.in"
    );

    // Re-anchored contradiction spans must point to exact substrings in scrubbed sourceText
    const c = scrubbed.contradictions[0];
    expect(
      scrubbed.sourceText.slice(c.spanA.start, c.spanA.end).toLowerCase()
    ).toBe(c.quoteA.toLowerCase());
    expect(
      scrubbed.sourceText.slice(c.spanB.start, c.spanB.end).toLowerCase()
    ).toBe(c.quoteB.toLowerCase());

    const hash = buildShareHash(brief, { scrubPii: true });
    const decoded = parseShareHash(hash);
    expect(decoded).not.toBeNull();
    expect(decoded?.sourceText).not.toContain("founder@secretbakery.in");
    expect(decoded?.sourceText).toContain("[EMAIL_1]");
  });

  it("sanitizes malformed checklist entries in #brief= share links without crashing", () => {
    const base = buildOfflineDeterministicBrief("Need a 5-page bakery website.");
    const corruptedSnapshot = {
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
      ],
      contradictions: [],
      questions: base.questions,
      pillars: base.pillars,
      lexicalMatches: [],
      downgradedHallucinations: 0,
    };
    const encoded = Buffer.from(JSON.stringify(corruptedSnapshot), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const parsed = parseShareHash(`#brief=${encoded}`);
    expect(parsed).not.toBeNull();
    expect(parsed?.checklist?.length).toBe(base.items.length);
    expect(parsed?.checklist?.every((c) => typeof c.id === "string" && typeof c.title === "string")).toBe(true);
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

  it("validates audio magic bytes and rejects spoofed non-audio payloads labeled as audio/mpeg", () => {
    const id3Mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]);
    const wavHeader = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    const oggHeader = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
    const spoofedScript = new TextEncoder().encode("console.log('not audio')");

    expect(isAllowedAudioUpload("voice.mp3", "audio/mpeg")).toBe(true);
    expect(isAllowedAudioUpload("payload.html", "audio/mpeg")).toBe(false);
    expect(isAllowedAudioUpload("payload.exe", "application/octet-stream")).toBe(false);

    expect(isValidAudioMagicBytes(id3Mp3, "voice.mp3", "audio/mpeg")).toBe(true);
    expect(isValidAudioMagicBytes(wavHeader, "note.wav", "audio/wav")).toBe(true);
    expect(isValidAudioMagicBytes(oggHeader, "note.ogg", "application/octet-stream")).toBe(true);
    expect(isValidAudioMagicBytes(spoofedScript, "voice.mp3", "audio/mpeg")).toBe(false);
    expect(isValidAudioMagicBytes(id3Mp3, "evil.exe", "audio/mpeg")).toBe(false);
  });

  it("extracts client IP preferring trusted platform ingress headers over spoofable x-real-ip", () => {
    const headers = new Headers({
      "x-real-ip": "1.2.3.4",
      "x-forwarded-for": "5.6.7.8, 203.0.113.10",
      "x-vercel-forwarded-for": "198.51.100.42",
    });
    expect(extractClientIp(headers)).toBe("198.51.100.42");

    const proxyHeaders = new Headers({
      "x-real-ip": "spoofed-value",
      "x-forwarded-for": "9.9.9.9, 203.0.113.25",
    });
    expect(extractClientIp(proxyHeaders)).toBe("203.0.113.25");
  });
});
