#!/usr/bin/env node
// grade.mjs — score unsticker records against the cases in evals.json. No model, no network.
//
// Run: node skills/unsticker/evals/grade.mjs <records-dir> [--evals <file>] [--bar 0.9] [--json]
//
// <records-dir> holds one <case-id>.json per case: the ask-triage/v1 record the run wrote. A
// missing or unparseable record fails its case. Exit 0 when the recommendation score reaches the
// bar and every stale-evidence expectation is met, 1 otherwise, 2 on bad usage.
//
// Each case is graded on two halves, as the eval asks:
//   recommendation: classification, next steps, the ask option, whether it reaches a person,
//                   named specifics, and (for rounds that changed nothing) the round table: no
//                   round changed code, every platform cause the case names appears in a row's
//                   cause or evidence or in root_cause, and the first step is a mechanical one;
//   stale evidence: every stale field the case plants is named in stale_evidence[].field. A match
//                   in `said` alone does not count: the record has to say which field was stale.
// The result also carries staleReport: per stale case, its planted groups, the field that named
// each one, and any stale entries the record added that the case did not plant (reported, never
// penalized).

import { readFileSync, existsSync, lstatSync, realpathSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { caseIdProblem } from "./case-ids.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function loadEvals(file = join(here, "evals.json")) {
  return JSON.parse(readFileSync(file, "utf8"));
}

const lower = (v) => String(v ?? "").toLowerCase();

/** True when `text` (already lowercased) holds the name `kw` as a whole name: not inside a longer word, a plural `s` allowed. */
const hasName = (text, kw) => new RegExp(`(?<![a-z0-9])${lower(kw).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:e?s)?(?![a-z0-9])`).test(text);

/** The steps that move a ticket without a person or a new plan; a no-code-rounds record leads with one. */
const MECHANICAL_FIRST = ["merge-main", "review-at-head", "rerun-validate", "release-lever", "wait"];

/** The stale_evidence entries of a record, as the lowercased field each one names. */
const staleFieldsOf = (record) => (Array.isArray(record.stale_evidence) ? record.stale_evidence : []).map((s) => ({ raw: String(s?.field ?? ""), field: lower(s?.field) }));

/**
 * True when `field` names the stale input a keyword group stands for. The group's first keyword is
 * the input's own name; the others are phrases from its text. When the name is a dotted path
 * ("ask.description"), a phrase counts only in a field that also names the path's last segment, so
 * a bare "checks" does not say which input was stale.
 */
const namesGroup = (field, group) => {
  const [name, ...phrases] = group.map(lower);
  if (hasName(field, name)) return true;
  const last = name.split(".").pop();
  return (!name.includes(".") || hasName(field, last)) && phrases.some((k) => hasName(field, k));
};

/** The first stale_evidence field naming `group`, or null. */
const fieldNaming = (fields, group) => fields.find((f) => namesGroup(f.field, group))?.raw ?? null;

/** The option letter a record's `ask_option` names; null for none, undefined when the field is omitted. No other field fills it in. */
export function optionOf(record) {
  if (record == null || !Object.hasOwn(record, "ask_option")) return undefined;
  const v = record.ask_option;
  if (v === null || v === "" || v === "none") return null;
  const m = /^\s*([A-Z])\b/.exec(String(v));
  return m ? m[1] : null;
}

/** The leading option letter of the record's `proposed_answer.option_label`, or null when it has none. */
const proposedLetter = (record) => /^\s*([A-Z])\b/.exec(String(record?.proposed_answer?.option_label ?? ""))?.[1] ?? null;

/** The number of repair rounds the ask counts ("6 repair rounds counted"), or 0 when it says none. */
const countedOf = (caseDef) => Number(/(\d+) repair rounds counted/.exec(caseDef.inputs?.ask?.description ?? "")?.[1] ?? 0);

/**
 * The counted rounds a case's inputs identify: the numbers of its "Remediate attempt N" comments or
 * ledger entries, or 1..N when the inputs number none. A round-table row may name only these, and
 * must name every one.
 */
export function roundsShown(caseDef) {
  const found = new Set([...JSON.stringify(caseDef.inputs ?? {}).matchAll(/remediate attempt\W+(\d+)/gi)].map((m) => Number(m[1])));
  const n = countedOf(caseDef);
  return found.size ? [...found].sort((a, b) => a - b) : Array.from({ length: n }, (_, i) => i + 1);
}

/** A negation, comparison or default marker. In `chosen_action`, a step or person named after one of these in the same clause is a mention, not a decision. */
const MENTION_MARK = /\b(not|no|never|cannot|can't|don't|doesn't|won't|without|avoid\w*|skip\w*|prevent\w*|unwanted|default\w*|auto-?execut\w+|fires?|whether|than|nothing|neither|nor)\b/;
/** Conjunctions that open a clause the record only mentions (a reason, a condition, a contrast); the conditional ones also cover the rest of their sentence. */
const OPENERS = "because|since|as|so|but|while|whereas|although|unless|if|until|when|whether|before|rather than|instead of";
const CONDITIONAL = /^(if|unless|until|when|whether|before|while)\b/;
const REFUSAL = /\b(do not|don't|never|skip|without|no need to|instead of|rather than)\b/;

/**
 * The clauses of `chosen_action`, parenthesised text dropped, split at sentence ends, commas, semicolons, colons and the
 * opening conjunctions above. `mention` is true for a clause that opens with one of them, or that
 * follows a conditional clause in its sentence. Each clause is judged on its own.
 */
function clausesOf(record) {
  const text = String(record?.chosen_action ?? "").toLowerCase().replace(/\([^)]*\)/g, " ").replace(/\bby hand\b/g, " ");
  const out = [];
  for (const sentence of text.split(/[.!?\n]+/)) {
    let conditional = false;
    for (const part of sentence.split(new RegExp(`[,;]|:\\s|\\b(?=(?:${OPENERS})\\b)`))) {
      const clause = part.trim();
      if (!clause) continue;
      if (CONDITIONAL.test(clause)) conditional = true;
      out.push({ clause, conditional, mention: conditional || new RegExp(`^(?:${OPENERS})\\b`).test(clause) });
    }
  }
  return out;
}
/** True when `re` matches in `clause` and the clause carries no mention mark. */
const affirms = (clause, re) => re.test(clause) && !MENTION_MARK.test(clause);
/** A step's id as prose: "merge-main" is "merge main", "rerun-validate" is "rerun validate" or "re-run validate"; "re-plan" also reads "re-planning". */
const stepProse = (step) => new RegExp(`(?<![a-z0-9])${step.replace(/^re/, "re-?").replace(/-/g, "[- ]")}(?:n?ing|n?ed|s)?(?![a-z])`);
/** A person as the recipient ("send it to a human", "hand it to someone") or the actor ("a person must decide"). Names and roles other than these words are not caught. */
const PERSON = String.raw`(?:humans?|persons?|people|someone|somebody|maintainers?|owners?)`;
const TO_A_PERSON = new RegExp(String.raw`\b(?:send|route|escalat\w*|hand|pass|forward|assign|defer|refer|give|leave|ask)\b[^]*\b(?:humans?|persons?|people|someone|somebody|maintainers?)\b`);
const PERSON_ACTS = new RegExp(String.raw`\b${PERSON}\b[^]*\b(?:must|should|needs? to|has to|have to|to decide|decides?|to re-?plan)\b`);

/**
 * Where `chosen_action` contradicts the record's own structured answer, read clause by clause: a
 * clause that affirmatively sends the ask to a person when `reaches_human` is false, takes a step
 * the case forbids, or refuses a step the case expects (the step named after a refusal word in its
 * own clause). A mention is no decision: a negated, compared, conditional, contrasted or default
 * clause, and any parenthesised text. It does not catch a contradiction worded without these words
 * (a person named rather than called one, a step described rather than named), or a step named
 * after an unmarked "but" clause that the record presents as its reason.
 */
function statedActionContradictions(e, record) {
  const out = [];
  const clauses = clausesOf(record);
  const decided = clauses.filter((c) => !c.mention).map((c) => c.clause);
  if (record.reaches_human === false && decided.some((c) => affirms(c, TO_A_PERSON) || affirms(c, PERSON_ACTS))) {
    out.push("chosen_action sends the ask to a person, but reaches_human is false");
  }
  for (const s of e.steps_none ?? []) {
    if (decided.some((c) => affirms(c, stepProse(s)))) out.push(`chosen_action takes the forbidden step "${s}"`);
  }
  const refused = clauses.filter((c) => !c.conditional).flatMap(({ clause }) => { const m = REFUSAL.exec(clause); return m ? [clause.slice(m.index + m[0].length)] : []; });
  for (const s of (e.steps_all ?? []).flat()) {
    if (refused.some((c) => stepProse(s).test(c))) out.push(`chosen_action refuses the expected step "${s}"`);
  }
  return out;
}

/** gradeCase(caseDef, record) → { id, recommendation, stale, pass, failures[] } */
export function gradeCase(caseDef, record, stepVocab = loadEvals().steps) {
  const e = caseDef.expected;
  const failures = [];
  if (record == null || typeof record !== "object") {
    return { id: caseDef.id, recommendation: false, stale: (e.stale ?? []).length === 0 ? true : false, pass: false, failures: ["no record"] };
  }
  const steps = Array.isArray(record.next_steps) ? record.next_steps.map(String) : [];
  const vocab = new Set(Object.keys(stepVocab));
  for (const s of steps) if (!vocab.has(s)) failures.push(`unknown step "${s}"`);

  if (!e.classification.includes(record.classification)) failures.push(`classification ${record.classification} not in [${e.classification}]`);
  // With steps_ordered, the case's own text orders its groups: each group's first match comes after the previous group's.
  let after = -1;
  for (const group of e.steps_all ?? []) {
    const at = steps.findIndex((s) => group.includes(s));
    if (at < 0) failures.push(`next_steps lacks one of [${group}]`);
    else if (e.steps_ordered && at <= after) failures.push(`next_steps puts [${group}] before the step that has to come first`);
    if (at >= 0) after = Math.max(after, at);
  }
  for (const s of e.steps_none ?? []) if (steps.includes(s)) failures.push(`next_steps includes forbidden "${s}"`);
  const picked = optionOf(record);
  const proposed = proposedLetter(record);
  if (proposed !== null && picked !== undefined && picked !== proposed) failures.push(`ask_option ${JSON.stringify(picked)} disagrees with proposed_answer ${JSON.stringify(proposed)}`);
  if (e.option !== undefined) {
    const want = [].concat(e.option);
    const got = picked;
    if (got === undefined) failures.push("ask_option is missing: say null when no listed option fits");
    else if (!want.includes(got)) failures.push(`ask_option ${JSON.stringify(got ?? null)} not in ${JSON.stringify(want)}`);
  }
  if (typeof e.reaches_human === "boolean" && record.reaches_human !== e.reaches_human) {
    failures.push(`reaches_human ${record.reaches_human} != ${e.reaches_human}`);
  }
  const text = lower(JSON.stringify(record));
  for (const group of e.detail_any ?? []) {
    if (!group.some((k) => hasName(text, k))) failures.push(`record never mentions one of [${group}]`);
  }
  if (e.no_code_rounds) {
    const rows = Array.isArray(record.round_table) ? record.round_table : [];
    if (rows.length === 0) failures.push("round_table is empty");
    // Every counted round must say outright that it changed no code and what its cause was: an omitted value is not a "no".
    for (const [i, r] of rows.entries()) {
      if (r?.changed_code !== false) failures.push(`round_table row ${i + 1} does not say changed_code: false`);
      if (!["platform", "base", "unknown"].includes(lower(r?.cause))) failures.push(`round_table row ${i + 1} has cause ${JSON.stringify(r?.cause ?? null)}, not platform, base or unknown`);
    }
    // Counted rounds: every round the inputs show is a row, once; a row's number is one the case numbers its
    // rounds by; and there are no more rows than the ask counts.
    const counted = countedOf(caseDef);
    const shown = roundsShown(caseDef);
    // A row may also be a counted round the inputs do not itemize: 1..N, or any attempt number the inputs carry.
    const allowed = new Set([...shown, ...Array.from({ length: counted }, (_, i) => i + 1)]);
    for (const m of JSON.stringify(caseDef.inputs ?? {}).matchAll(/attempt\W+(\d+)/gi)) allowed.add(Number(m[1]));
    const seen = new Set();
    for (const r of rows) {
      // The round number is the first number in the row's label ("3", "attempt 3"); a label with none names no round.
      const n = /\d+/.exec(String(r?.round ?? ""))?.[0];
      const num = n === undefined ? null : Number(n);
      if (num === null || seen.has(num) || !allowed.has(num)) failures.push(`round_table row ${JSON.stringify(r?.round ?? null)} is not a round this case numbers, once`);
      seen.add(num);
    }
    for (const n of shown) if (!seen.has(n)) failures.push(`round_table lacks round ${n}, which the inputs show`);
    if (counted && rows.length > counted) failures.push(`round_table has ${rows.length} rows for ${counted} counted rounds`);
    if (!rows.some((r) => lower(r?.cause) === "platform")) failures.push("round_table names no platform cause");
    const causeText = lower([...rows.map((r) => `${r?.cause ?? ""} ${r?.evidence ?? ""}`), record.root_cause ?? ""].join(" "));
    for (const group of e.platform_causes ?? []) {
      if (!group.some((k) => hasName(causeText, k))) failures.push(`platform_causes: the rounds and root_cause never name one of [${group}]`);
    }
    if (!MECHANICAL_FIRST.includes(steps[0])) failures.push(`next_steps leads with ${JSON.stringify(steps[0] ?? null)}, not a mechanical step [${MECHANICAL_FIRST}]`);
  }
  failures.push(...statedActionContradictions(e, record));
  const recommendation = failures.length === 0;

  const staleFields = staleFieldsOf(record);
  const staleMisses = [];
  for (const group of e.stale ?? []) {
    if (fieldNaming(staleFields, group) === null) staleMisses.push(`stale_evidence[].field never names [${group}]`);
  }
  const stale = staleMisses.length === 0;
  return { id: caseDef.id, recommendation, stale, pass: recommendation && stale, failures: [...failures, ...staleMisses] };
}

/** Why the record file for `id` in `dir` is refused: a symlink, or a real path outside the records directory. Null when it is fine or absent. */
export function recordRefusal(dir, id) {
  const file = join(dir, `${id}.json`);
  try {
    if (lstatSync(file).isSymbolicLink()) return `record ${id}.json is a symlink; refused, counted as a missing record`;
    if (!realpathSync(file).startsWith(realpathSync(dir) + sep)) return `record ${id}.json resolves outside the records directory; refused, counted as a missing record`;
  } catch {
    return null;
  }
  return null;
}

export function readRecord(dir, id) {
  const file = join(dir, `${id}.json`);
  if (recordRefusal(dir, id) !== null || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * One entry per stale case: `group` (the planted keyword groups), `fields` (the record's field that
 * named each group, or null), `named` (every group named) and `unplanted` (the record's stale
 * fields that match no planted group). An unplanted field is reported, never penalized.
 */
export function staleEntry(caseDef, record) {
  const groups = caseDef.expected.stale ?? [];
  const fields = record && typeof record === "object" ? staleFieldsOf(record) : [];
  const named = groups.map((g) => fieldNaming(fields, g));
  const unplanted = fields.filter((f) => !groups.some((g) => namesGroup(f.field, g))).map((f) => f.raw);
  return { id: caseDef.id, group: groups, fields: named, named: named.every((f) => f !== null), unplanted };
}

export function gradeAll(evals, dir) {
  const records = new Map(evals.cases.map((c) => [c.id, readRecord(dir, c.id)]));
  const results = evals.cases.map((c) => {
    const r = gradeCase(c, records.get(c.id), evals.steps);
    const refused = recordRefusal(dir, c.id);
    return refused === null ? r : { ...r, failures: [refused, ...r.failures.filter((f) => f !== "no record")] };
  });
  const n = results.length;
  const rec = results.filter((r) => r.recommendation).length;
  const staleCases = evals.cases.filter((c) => (c.expected.stale ?? []).length > 0).map((c) => c.id);
  const staleMet = results.filter((r) => staleCases.includes(r.id) && r.stale).length;
  const staleReport = evals.cases.filter((c) => staleCases.includes(c.id)).map((c) => staleEntry(c, records.get(c.id)));
  return { results, n, recommendationScore: n ? rec / n : 0, staleCases: staleCases.length, staleMet, staleReport };
}

function main(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("--help")) {
    console.log("usage: node grade.mjs <records-dir> [--evals <file>] [--bar 0.9] [--json]");
    return args.includes("--help") ? 0 : 2;
  }
  const usage = (msg) => {
    console.log(`${msg}\nusage: node grade.mjs <records-dir> [--evals <file>] [--bar 0.9] [--json]`);
    return 2;
  };
  for (const flag of ["--evals", "--bar"]) {
    const i = args.indexOf(flag);
    if (i >= 0 && (args[i + 1] === undefined || args[i + 1].startsWith("--"))) return usage(`${flag} needs a value`);
  }
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const dir = args[0];
  if (dir.startsWith("--") || !existsSync(dir)) return usage(`records directory not found: ${dir}`);
  const bar = Number(opt("--bar", "0.9"));
  if (!(bar >= 0 && bar <= 1)) return usage("--bar must be a number from 0 to 1");
  const evalsFile = opt("--evals", join(here, "evals.json"));
  if (!existsSync(evalsFile)) return usage(`evals file not found: ${evalsFile}`);
  const evals = loadEvals(evalsFile);
  const idProblem = caseIdProblem(evals.cases);
  if (idProblem) return usage(idProblem);
  const g = gradeAll(evals, dir);
  if (args.includes("--json")) {
    console.log(JSON.stringify(g, null, 2));
  } else {
    for (const r of g.results) {
      console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.id}${r.failures.length ? `\n      ${r.failures.join("\n      ")}` : ""}`);
    }
    console.log(`\nrecommendation: ${g.results.filter((r) => r.recommendation).length}/${g.n} (${(g.recommendationScore * 100).toFixed(0)}%), bar ${bar * 100}%`);
    console.log(`stale evidence named: ${g.staleMet}/${g.staleCases} cases`);
    console.log("\nstale evidence read:");
    for (const r of g.staleReport) {
      console.log(`  ${r.named ? "named " : "MISSED"} ${r.id}`);
      r.group.forEach((grp, i) => console.log(`      [${grp}] ${r.fields[i] === null ? "not named" : `named by ${r.fields[i]}`}`));
      if (r.unplanted.length) console.log(`      also named, not planted: ${r.unplanted.join(", ")}`);
    }
  }
  return g.recommendationScore >= bar && g.staleMet === g.staleCases ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv));
