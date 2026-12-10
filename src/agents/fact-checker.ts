/**
 * Fact Checker agent.
 *   0. With a research pack (research-pack.ts), claims the pack covers are judged against it without search.
 *   1. Research (model per src/agents/routing.ts + server-side web search): checks the remaining claims.
 *   2. Structuring (Haiku 5.5): turns the findings into FactCheck JSON. Mechanical, and checked by 3.
 *   3. Code rules: a source only counts if web search actually returned that URL and the site is
 *      on the reputable list; "supported" needs 2 such sources, otherwise it is downgraded.
 */
import type { Llm } from "./llm";
import { route } from "./routing";
import { type FactCheck, FactCheckSchema, type Script, TIKTOK_BONUS_ID } from "./schemas";
import { checkAgainstPack, sourcesForFacts, type VerifiedPack } from "./research-pack";
import { isReputable, normalizeUrl, TRUSTED_LIST_FOR_PROMPT } from "./sources";

export const MIN_SOURCES = 2;

const RESEARCH_SYSTEM = `You are the fact checker for Wonderscraps, a curiosity-science channel. A wrong fact can get the channel demonetized and misleads young viewers, so you are strict.

For each claim:
- Search the web and find at least ${MIN_SOURCES} independent reputable sources that support the claim AS WORDED, including its numbers and simplifications.
- Reputable means: ${TRUSTED_LIST_FOR_PROMPT}. Trivia sites, content farms, forums, Quora/Reddit, YouTube and Wikipedia do not count (Wikipedia can point you to real sources).
- Verdicts: "supported" (2+ reputable sources agree and the wording is fair), "needs_rewrite" (the core fact is right but a number, word or missing caveat makes it wrong or misleading; give the corrected narration line), "unsupported" (cannot be verified or is false; suggest a replacement line or cutting it).
- Also judge the narration around the claim: a true fact framed misleadingly is "needs_rewrite".

Write your findings claim by claim. For every claim give: claim id, verdict, a one or two sentence explanation, a suggested rewrite if needed, and each source as its exact URL with the publisher name and what it says. Only list URLs you actually opened or saw in search results.`;

const STRUCTURE_SYSTEM = `Convert a fact checker's written findings into the required JSON. Copy verdicts, explanations, rewrites and URLs exactly as written; do not add, drop or change any source or verdict. If the findings do not mention a claim id, give it verdict "unsupported" with explanation "Not checked".`;

export type CheckedClaim = FactCheck["claims"][number] & {
  /** Sources that passed the code rules. */
  acceptedSources: { url: string; publisher: string; supports: string }[];
  /** Why the verdict was changed by code, if it was. */
  downgradedBecause?: string;
  /** True when the verdict was carried over from an earlier round because the claim did not change. */
  reused?: boolean;
  /** True when the verdict came from the research pack rather than web search. */
  fromPack?: boolean;
};

export type FactCheckResult = {
  pass: boolean;
  claims: CheckedClaim[];
  notes: string;
  /** Raw research text, kept for the human reviewer. */
  research: string;
};

/** One claim with the narration it appears in, as the checker sees it. Also the key for reusing a verdict. */
export function claimLine(script: Script, c: Script["claims"][number]): string {
  const narration = c.beatId === TIKTOK_BONUS_ID ? script.tiktokBonus.narration : script.beats.find((b) => b.id === c.beatId)?.narration;
  return `${c.id}: ${c.claim}\n   Narration it appears in (${c.beatId}): "${narration ?? ""}"`;
}

export function claimsForPrompt(script: Script, claims = script.claims): string {
  return claims.map((c) => claimLine(script, c)).join("\n");
}

/** Searches allowed for one research call: about 1 per claim, at least 5 (3 often ran out before finding 2 reputable sites, 2026-12-10), capped at 8. */
export function searchBudget(claimCount: number): number {
  return Math.min(8, Math.max(5, claimCount));
}

/** A check of an earlier version of the script, so unchanged claims are not researched again. */
export type PriorCheck = { script: Script; result: FactCheckResult };

export type FactCheckOptions = {
  prior?: PriorCheck;
  /** Pre-researched facts. Claims the pack covers are judged without web search. */
  pack?: VerifiedPack;
};

/**
 * Checks the script's claims, cheapest first:
 *   1. With a prior check, a claim that already passed and whose wording and narration are unchanged keeps
 *      its verdict and sources.
 *   2. With a research pack, claims the pack covers are judged against it (one Opus call, no web search).
 *   3. Everything else gets web research.
 */
export async function factCheck(llm: Llm, script: Script, opts: FactCheckOptions = {}): Promise<FactCheckResult> {
  const { prior, pack } = opts;
  const reused = new Map<string, CheckedClaim>();
  if (prior) {
    const before = new Map(prior.script.claims.map((c) => [c.id, claimLine(prior.script, c)]));
    for (const c of prior.result.claims) {
      const claim = script.claims.find((x) => x.id === c.claimId);
      if (c.verdict === "supported" && claim && before.get(c.claimId) === claimLine(script, claim)) reused.set(c.claimId, { ...c, reused: true });
    }
  }
  let toCheck = script.claims.filter((c) => !reused.has(c.id));
  const done = new Map<string, CheckedClaim>(reused);
  const notes: string[] = [];
  const research: string[] = [];

  if (pack && toCheck.length) {
    const pc = await checkAgainstPack(llm, script, claimsForPrompt(script, toCheck), pack);
    for (const c of pc.claims) {
      if (c.coverage !== "covered" || !toCheck.some((x) => x.id === c.claimId)) continue;
      const sources = sourcesForFacts(pack, c.factIds);
      const out: CheckedClaim = {
        claimId: c.claimId,
        verdict: c.verdict,
        explanation: c.explanation,
        suggestedRewrite: c.suggestedRewrite,
        sources,
        acceptedSources: sources,
        fromPack: true,
      };
      if (c.verdict === "supported" && sources.length < MIN_SOURCES) {
        out.verdict = "needs_rewrite";
        out.downgradedBecause = `The pack facts it relies on have only ${sources.length} working reputable source site(s); need ${MIN_SOURCES}.`;
      }
      done.set(c.claimId, out);
    }
    if (pc.notes.trim()) notes.push(pc.notes.trim());
    toCheck = toCheck.filter((c) => !done.has(c.id));
  }

  if (toCheck.length) {
    const web = await webCheck(llm, script, toCheck);
    for (const c of web.claims) done.set(c.claimId, c);
    if (web.notes.trim()) notes.push(web.notes.trim());
    research.push(web.research);
  }
  // Nothing was re-checked: every verdict came from the prior round, so its notes still apply.
  if (prior && reused.size === script.claims.length) {
    notes.push(prior.result.notes);
    research.push(prior.result.research);
  }

  const claims = script.claims.map((c) => done.get(c.id) as CheckedClaim);
  return { pass: claims.every((c) => c.verdict === "supported"), claims, notes: notes.filter(Boolean).join("\n"), research: research.join("\n\n") };
}

/** Web research (Opus + web search), structuring (Haiku), then the code rules, for the given claims only. */
async function webCheck(llm: Llm, script: Script, claims: Script["claims"]): Promise<FactCheckResult> {
  const research = await llm.research({
    step: "fact-check-research",
    system: RESEARCH_SYSTEM,
    ...route("factResearch"),
    maxSearches: searchBudget(claims.length),
    user: [
      `Script title: ${script.title}`,
      `Full narration: ${script.beats.map((b) => b.narration).join(" ")}`,
      ``,
      `Claims to check:`,
      claimsForPrompt(script, claims),
    ].join("\n"),
  });

  const structured = await llm.structured({
    step: "fact-check-structure",
    ...route("factStructure"),
    system: STRUCTURE_SYSTEM,
    user: `Claim ids: ${claims.map((c) => c.id).join(", ")}\n\n## Findings\n${research.text}`,
    schema: FactCheckSchema,
  });

  return applyRules({ ...script, claims }, structured, research.retrievedUrls.concat(research.citedUrls), research.text);
}

/** The code half of the fact check. Exported for tests. */
export function applyRules(script: Script, fc: FactCheck, retrievedUrls: string[], researchText: string): FactCheckResult {
  const retrieved = new Set(retrievedUrls.map(normalizeUrl));
  const byId = new Map(fc.claims.map((c) => [c.claimId, c]));

  const claims: CheckedClaim[] = script.claims.map((claim) => {
    const found = byId.get(claim.id) ?? {
      claimId: claim.id,
      verdict: "unsupported" as const,
      explanation: "The fact checker returned no verdict for this claim.",
      suggestedRewrite: null,
      sources: [],
    };
    const accepted = dedupeByHost(found.sources.filter((s) => retrieved.has(normalizeUrl(s.url)) && isReputable(s.url)));
    const out: CheckedClaim = { ...found, acceptedSources: accepted };
    if (found.verdict === "supported" && accepted.length < MIN_SOURCES) {
      out.verdict = "needs_rewrite";
      out.downgradedBecause = `Only ${accepted.length} reputable source(s) that web search actually returned; need ${MIN_SOURCES}.`;
    }
    return out;
  });

  return { pass: claims.every((c) => c.verdict === "supported"), claims, notes: fc.notes, research: researchText };
}

/** Two pages from the same site are one source, not two. */
function dedupeByHost<T extends { url: string }>(sources: T[]): T[] {
  const seen = new Set<string>();
  return sources.filter((s) => {
    const host = normalizeUrl(s.url).split("/")[0];
    if (seen.has(host)) return false;
    seen.add(host);
    return true;
  });
}

/** Turns a failed check into revision notes for the Script Writer. */
export function feedbackFrom(result: FactCheckResult): string[] {
  const notes = result.claims
    .filter((c) => c.verdict !== "supported")
    .map((c) => {
      const fix = c.suggestedRewrite ? ` Suggested line: "${c.suggestedRewrite}"` : " Cut it or replace it with a verifiable fact.";
      const why = c.downgradedBecause ?? c.explanation;
      return `Claim ${c.claimId} is ${c.verdict.replace("_", " ")}: ${why}${fix}`;
    });
  if (result.notes.trim()) notes.push(`Fact checker notes: ${result.notes.trim()}`);
  return notes;
}

/** Source list for the YouTube description: one line per accepted source, deduplicated. */
export function sourcesForDescription(result: FactCheckResult): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const c of result.claims)
    for (const s of c.acceptedSources) {
      const k = normalizeUrl(s.url);
      if (seen.has(k)) continue;
      seen.add(k);
      lines.push(`- ${s.publisher}: ${s.url}`);
    }
  return lines.length ? `Sources:\n${lines.join("\n")}` : "";
}
