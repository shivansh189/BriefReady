import { ClientQuestion, PILLAR_META } from "./schemas";
import { buildDeliverablesChecklist, CompiledBrief } from "./verifier";

function statusTag(status: string): string {
  switch (status) {
    case "confirmed":
      return "Confirmed";
    case "user_confirmed":
      return "Manual Override";
    case "unclear":
      return "Unclear";
    default:
      return "To be confirmed";
  }
}

export function formatWhatsAppQuestions(
  brief: CompiledBrief,
  selectedIds?: Set<string>
): string {
  const chosen = selectedIds
    ? brief.questions.filter((q) => selectedIds.has(q.id))
    : brief.questions;

  const p0 = chosen.filter((q) => q.priority === "P0");
  const p1 = chosen.filter((q) => q.priority === "P1");

  const lines: string[] = [
    `Hi! Thanks for sharing the details for *${brief.projectTitle}*.`,
    `To give you an accurate quote and timeline, could you confirm these quick points?`,
    "",
  ];

  if (p0.length > 0) {
    lines.push("*Quote Blockers (P0):*");
    p0.forEach((q, idx) => {
      lines.push(`${idx + 1}. ${q.question}`);
    });
    lines.push("");
  }

  if (p1.length > 0) {
    lines.push("*Alignment Clarifications (P1):*");
    p1.forEach((q, idx) => {
      lines.push(`${idx + 1}. ${q.question}`);
    });
    lines.push("");
  }

  lines.push("Once confirmed, I will send over the milestone plan and estimate.");
  return lines.join("\n").trim();
}

export function formatEmailQuestions(
  brief: CompiledBrief,
  selectedIds?: Set<string>,
  emailSignature = "Best regards,"
): string {
  const chosen = selectedIds
    ? brief.questions.filter((q) => selectedIds.has(q.id))
    : brief.questions;

  const p0 = chosen.filter((q) => q.priority === "P0");
  const p1 = chosen.filter((q) => q.priority === "P1");

  const lines: string[] = [
    `Subject: Quick clarifications before quoting: ${brief.projectTitle}`,
    "",
    "Hi,",
    "",
    `Thank you for sending over your requirements for ${brief.projectTitle}. Before I finalize the estimate and delivery schedule, could you clarify the items below?`,
    "",
  ];

  if (p0.length > 0) {
    lines.push("Priority Clarifications (Required for Estimate):");
    p0.forEach((q, idx) => {
      lines.push(`  ${idx + 1}. ${q.question}`);
    });
    lines.push("");
  }

  if (p1.length > 0) {
    lines.push("Alignment Details:");
    p1.forEach((q, idx) => {
      lines.push(`  ${idx + 1}. ${q.question}`);
    });
    lines.push("");
  }

  lines.push(emailSignature.trim() || "Best regards,");
  return lines.join("\n");
}

export function formatMarkdownBrief(brief: CompiledBrief): string {
  const lines: string[] = [
    `# ${brief.projectTitle}`,
    "",
    `**Readiness Score:** ${brief.readinessScore}% | **Verification Mode:** ${brief.providerLabel}`,
    "",
    `> ${brief.summary}`,
    "",
    "## Scope & Evidence Breakdown",
    "",
  ];

  for (const item of brief.items) {
    const pillarLabel = PILLAR_META[item.pillar].label;
    lines.push(`- **[${statusTag(item.status)}] ${pillarLabel} (${item.label}):** ${item.claim}`);
    if (item.verbatimQuote) {
      const quoteLabel =
        item.status === "user_confirmed"
          ? "Original source quote (before manual override)"
          : "Receipt";
      lines.push(`  - ${quoteLabel}: \`"${item.verbatimQuote}"\``);
    }
    if (item.riskNote && item.status !== "confirmed") {
      lines.push(`  - Note: ${item.riskNote}`);
    }
  }

  const checklist = brief.checklist ?? buildDeliverablesChecklist(brief.items);
  lines.push("", "## Deliverables Checklist", "");
  for (const chk of checklist) {
    const mark = chk.status === "done" ? "x" : " ";
    const suffix =
      chk.status === "done"
        ? " _(Completed)_"
        : chk.status === "confirmed"
          ? " _(Confirmed)_"
          : " _(Blocked - To be confirmed)_";
    lines.push(`- [${mark}] ${chk.title}${suffix}`);
  }

  if (brief.contradictions.length > 0) {
    lines.push("", "## Contradiction Alerts", "");
    for (const c of brief.contradictions) {
      lines.push(`- **${c.title}:** ${c.description} (\`"${c.quoteA}"\` vs \`"${c.quoteB}"\`)`);
    }
  }

  lines.push("", "## Open Client Questions", "");
  for (const q of brief.questions) {
    lines.push(`- [ ] **[${q.priority}]** ${q.question}`);
  }

  return lines.join("\n");
}

export function formatEditableBriefAndChecklist(brief: CompiledBrief): string {
  const checklist = brief.checklist ?? buildDeliverablesChecklist(brief.items);
  const lines: string[] = [
    `PROJECT BRIEF: ${brief.projectTitle}`,
    `Readiness: ${brief.readinessScore}% (${brief.providerLabel})`,
    "",
    brief.summary,
    "",
    "CONFIRMED & OPEN SCOPE:",
  ];

  for (const item of brief.items) {
    const pillarLabel = PILLAR_META[item.pillar].label;
    lines.push(
      `- [${statusTag(item.status)}] ${pillarLabel} (${item.label}): ${item.claim}`
    );
    if (item.verbatimQuote) {
      const quoteLabel =
        item.status === "user_confirmed"
          ? "Original source quote (before manual override)"
          : "Client quote";
      lines.push(`  ${quoteLabel}: "${item.verbatimQuote}"`);
    }
  }

  lines.push("", "DELIVERABLES CHECKLIST:");
  for (const chk of checklist) {
    const box = chk.status === "done" ? "[x]" : "[ ]";
    const state =
      chk.status === "done"
        ? "Done"
        : chk.status === "confirmed"
          ? "Ready"
          : "Blocked: To be confirmed";
    lines.push(`${box} ${chk.title} (${state})`);
  }

  return lines.join("\n");
}

export function formatJiraTasks(brief: CompiledBrief): string {
  const lines: string[] = [
    `### Epic: ${brief.projectTitle} (Readiness: ${brief.readinessScore}%)`,
    "",
  ];

  brief.items.forEach((item, idx) => {
    const check = item.status === "confirmed" || item.status === "user_confirmed" ? "x" : " ";
    lines.push(
      `- [${check}] **TASK-${idx + 1} [${item.label}]**: ${item.claim} _(${statusTag(item.status)})_`
    );
  });

  lines.push("", "### Discovery & Client Sign-Off Blockers");
  brief.questions.forEach((q: ClientQuestion, idx: number) => {
    lines.push(`- [ ] **DISC-${idx + 1} [${q.priority}]**: ${q.question}`);
  });

  return lines.join("\n");
}
