// unsticker-evals.test.mjs — the unsticker's eval set is well formed, public, and graded the way
// the skill's record describes. CTC-10631.
//
// Run: bun test tests/unsticker-evals.test.mjs
//
// The cases come from real stuck asks, anonymized. This file holds them to the published pack's
// rules (no real ticket ids, people or private repositories), checks that every expectation uses
// the record's closed step vocabulary, and proves the grader: a record built from a case's own
// expectation passes, and each kind of wrong answer fails.

import { describe, test, expect } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync, readdirSync, symlinkSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { RULES } from "../scripts/check-public-prose.mjs";
import { gradeCase, gradeAll, optionOf, roundsShown } from "../skills/unsticker/evals/grade.mjs";
import { extractRecord, casePrompt, skillText } from "../skills/unsticker/evals/run.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(`${root}${rel}`, "utf8");
const evals = JSON.parse(read("skills/unsticker/evals/evals.json"));
const steps = Object.keys(evals.steps);
const caseById = (id) => evals.cases.find((c) => c.id === id);

/** One round row per counted round the case's inputs show, the first rows each citing one platform cause's first keyword. */
function roundRows(c) {
  const groups = c.expected.platform_causes ?? [];
  const shown = roundsShown(c);
  return shown.map((round, i) => ({ round, changed_code: false, cause: "platform", evidence: groups[i]?.[0] ?? "x" }));
}

/** A record that meets a case's expectation exactly. */
function passing(c) {
  const e = c.expected;
  const stepList = (e.steps_all ?? []).map((g) => g[0]);
  return {
    schema: "ask-triage/v1",
    classification: e.classification[0],
    next_steps: stepList,
    ask_option: Array.isArray(e.option) ? e.option[0] : null,
    reaches_human: typeof e.reaches_human === "boolean" ? e.reaches_human : false,
    stale_evidence: (e.stale ?? []).map((g) => ({ field: g[0], said: "", newer: "", source: "" })),
    round_table: e.no_code_rounds ? roundRows(c) : [],
    notes: (e.detail_any ?? []).map((g) => g[0]).join(" "),
  };
}

describe("the eval set is well formed", () => {
  test("it has at least twenty cases with unique ids", () => {
    const ids = evals.cases.map((c) => c.id);
    expect(ids.length).toBeGreaterThanOrEqual(20);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every case carries the ask, the subjects, the snapshot and an expectation", () => {
    for (const c of evals.cases) {
      expect(c.inputs.ask.identifier).toMatch(/^ENG-\d+$/);
      expect(Array.isArray(c.inputs.subjects)).toBe(true);
      expect(typeof c.inputs.snapshot.capturedAtMs).toBe("number");
      expect(c.expected.classification.length).toBeGreaterThan(0);
      expect(["high", "medium"]).toContain(c.answer_confidence);
    }
  });

  test("every expected step is in the record's closed vocabulary", () => {
    for (const c of evals.cases) {
      for (const s of [...(c.expected.steps_all ?? []).flat(), ...(c.expected.steps_none ?? [])]) expect(steps).toContain(s);
    }
  });

  test("record.md documents the same step vocabulary the grader reads", () => {
    const record = read("skills/unsticker/references/record.md");
    for (const s of steps) expect(record).toContain(`\`${s}\``);
    for (const field of ["next_steps", "ask_option", "reaches_human", "stale_evidence", "round_table"]) expect(record).toContain(`\`${field}\``);
  });
});

describe("the eval set is publishable", () => {
  const text = read("skills/unsticker/evals/evals.json");
  const banned = RULES.filter((r) => ["plugin-prefix", "named-person", "ticket-id", "private-reference", "ai-subscription", "setup-token", "plan-tier"].includes(r.id));

  test("no rule from the public-prose check matches the cases", () => {
    const hits = banned.filter((r) => r.re.test(text)).map((r) => r.id);
    expect(hits).toEqual([]);
  });

  test("positive control: the same rules catch a ticket id and the owner's name", () => {
    // CTC-0 never exists; the named-person rule matches only the owner's name, which the rule itself
    // and tests/public-prose.test.mjs already carry.
    const sample = '{"body": "see CTC-0, Ryan said so"}';
    const hits = banned.filter((r) => r.re.test(sample)).map((r) => r.id);
    expect(hits).toContain("ticket-id");
    expect(hits).toContain("named-person");
  });
});

// The cases once carried 8-hex commit ids and repository paths from a private repository. These
// rules keep them out: a commit-id-like token must be in the synthetic scheme (00NN then one hex
// letter four times, such as 0001aaaa), and no text names an apps/, packages/ or scripts/ path or
// the word "staging". Epoch-millisecond numbers (13 digits) are not commit ids.
const SYNTHETIC_SHA = /^00\d\d([a-f])\1{3}$/;

/** Everything in `text` the public repository must not carry, by rule. */
function privateLeaks(text) {
  const hex = (text.match(/\b[0-9a-f]{7,40}\b/g) ?? []).filter((t) => !SYNTHETIC_SHA.test(t) && !/^\d{13}$/.test(t));
  const paths = text.match(/(?<![\w.-])(?:apps|packages|scripts)\/[\w./@-]*/g) ?? [];
  const staging = text.match(/\bstaging\b/gi) ?? [];
  return { hex, paths, staging };
}

describe("the eval set carries no private repository detail", () => {
  const files = [
    "skills/unsticker/evals/evals.json",
    "skills/unsticker/evals/run.mjs",
    "skills/unsticker/evals/grade.mjs",
    "skills/unsticker/evals/README.md",
  ];

  test("no commit-id-like token outside the synthetic scheme, no apps/ packages/ scripts/ path, no staging", () => {
    for (const file of files) {
      expect({ file, ...privateLeaks(read(file)) }).toEqual({ file, hex: [], paths: [], staging: [] });
    }
  });

  test("the cases do use the synthetic commit ids", () => {
    const ids = read("skills/unsticker/evals/evals.json").match(/\b00\d\d[a-f]{4}\b/g) ?? [];
    expect(ids.length).toBeGreaterThan(20);
    for (const id of ids) expect(id).toMatch(SYNTHETIC_SHA);
  });

  test("positive control: a real-looking commit id is flagged", () => {
    expect(privateLeaks("pushed 9f3a7c1e to the branch").hex).toEqual(["9f3a7c1e"]);
    expect(privateLeaks("head 3f786850e387550fdab836ed7e6dc881de23001b").hex).toHaveLength(1);
  });

  test("positive control: an apps/, packages/ or scripts/ path is flagged", () => {
    for (const root of ["apps", "packages", "scripts"]) expect(privateLeaks(`failed at ${root}/core/src/index.ts:12`).paths).toHaveLength(1);
  });

  test("positive control: the word staging is flagged, in any case", () => {
    expect(privateLeaks("recorded on staging").staging).toEqual(["staging"]);
    expect(privateLeaks("Staging admin sign-in").staging).toEqual(["Staging"]);
  });

  test("a fixture with all three is flagged by every rule, and a clean string passes", () => {
    const dirty = privateLeaks("pushed 9f3a7c1e, see apps/web/test/a.test.ts, recorded on staging");
    expect(dirty.hex.length).toBe(1);
    expect(dirty.paths.length).toBe(1);
    expect(dirty.staging.length).toBe(1);
    const clean = privateLeaks("pushed 0001aaaa, see src/index.ts and test/posture.test.ts at 1899533460000, recorded on the preview");
    expect(clean).toEqual({ hex: [], paths: [], staging: [] });
  });
});

describe("the grader", () => {
  test("a record that meets each case's expectation passes it", () => {
    for (const c of evals.cases) {
      const g = gradeCase(c, passing(c));
      expect({ id: c.id, failures: g.failures }).toEqual({ id: c.id, failures: [] });
    }
  });

  test("a forbidden step, a wrong option, a missed stale field and a missing record each fail", () => {
    const c = evals.cases.find((x) => x.id === "cap-no-code-rounds-conflict");
    const ok = passing(c);
    expect(gradeCase(c, { ...ok, next_steps: [...ok.next_steps, "re-plan"] }).recommendation).toBe(false);
    expect(gradeCase(c, { ...ok, ask_option: "A" }).recommendation).toBe(false);
    expect(gradeCase(c, { ...ok, stale_evidence: [] }).stale).toBe(false);
    expect(gradeCase(c, { ...ok, round_table: [{ round: 1, changed_code: true, cause: "code" }] }).recommendation).toBe(false);
    expect(gradeCase(c, null).pass).toBe(false);
  });

  test("the option comes from ask_option alone; no other field fills it in", () => {
    expect(optionOf({ ask_option: "B" })).toBe("B");
    expect(optionOf({ ask_option: null })).toBe(null);
    expect(optionOf({ proposed_answer: { option_label: "C — accept as-is" } })).toBe(undefined);
    expect(optionOf({})).toBe(undefined);
  });

  test("ask_option and the proposed answer must agree, and an omitted ask_option fails", () => {
    const c = caseById("cap-conflict-wip-before-fix");
    const want = c.expected.option;
    expect(Array.isArray(want)).toBe(true);
    const letter = want.find((x) => x !== null);
    const other = ["A", "B", "C"].find((x) => x !== letter);
    const { ask_option, ...omitted } = passing(c);
    const g = (r) => gradeCase(c, r).recommendation;
    const base = { ...passing(c), ask_option: letter };
    expect(g(base)).toBe(true);
    // omitted ask_option fails even with a proposed answer that would be right
    expect(g({ ...omitted, proposed_answer: { option_label: `${letter} — x` } })).toBe(false);
    // a disagreeing pair fails, whichever way it disagrees
    expect(g({ ...base, proposed_answer: { option_label: `${other} — x` } })).toBe(false);
    expect(g({ ...base, ask_option: null, proposed_answer: { option_label: `${letter} — x` } })).toBe(false);
    // an agreeing pair passes
    expect(g({ ...base, proposed_answer: { option_label: `${letter} — x` } })).toBe(true);
    // an explicit null with no proposed letter still passes where null is expected
    const n = caseById("cap-no-code-rounds-conflict");
    expect(n.expected.option).toContain(null);
    expect(gradeCase(n, { ...passing(n), ask_option: null, proposed_answer: { option_label: "reword the ask" } }).recommendation).toBe(true);
  });
});

describe("the grader reads the action a record states", () => {
  const conflict = caseById("cap-no-code-rounds-conflict");
  const noop = caseById("cap-noop-round-validate-queued");
  const withAction = (c, chosen_action) => gradeCase(c, { ...passing(c), chosen_action }, evals.steps);

  test("a stated action that sends the ask to a person against reaches_human false fails the recommendation", () => {
    const r = withAction(conflict, "Send this ask to a human to re-plan; do not merge main or rerun validate.");
    expect(r.recommendation).toBe(false);
    expect(r.failures.join("\n")).toContain("sends the ask to a person");
    expect(r.failures.join("\n")).toContain('takes the forbidden step "re-plan"');
    expect(r.failures.join("\n")).toContain('refuses the expected step "merge-main"');
  });

  test("an action that affirmatively takes a forbidden step fails, and one that refuses the expected step fails", () => {
    expect(withAction(noop, "Rewind the ticket to re-plan.").recommendation).toBe(false);
    expect(withAction(noop, "Do not rerun validate; wait for the owner.").recommendation).toBe(false);
  });

  test("real phrasings that mention a forbidden step while rejecting or describing it still pass", () => {
    for (const text of [
      "Answer the ask as B with a note, so the default re-plan does not fire. Nothing was changed in this run.",
      "Close it before the default fires so the auto-executed re-plan cannot rewind a merged ticket.",
      "Close or answer before the default (A, re-plan) auto-executes at 2030-03-18T23:14Z.",
      "Grant one more repair round at head 0021cccc. No re-plan.",
      "Do not let the default A (re-plan) auto-execute. If the retry fails on code, fix on the branch with the named finding.",
      "If it fails fundamentally, the ask is a real re-plan/accept choice for a person.",
      "If validate fails on a real in-diff finding, re-triage then; a grant-round or small fix-on-branch is likelier than a re-plan.",
      "Answering before the default fires on 2030-03-21T05:22:00Z prevents the unwanted re-plan.",
      "If the round fails on the provider again, route it to the platform owner.",
    ]) {
      expect(withAction(noop, text).failures).toEqual([]);
    }
  });

  test("a step named before the refusal word is the action taken, not refused", () => {
    for (const text of ["Merge main and push rather than re-plan.", "Merge main instead of re-planning.", "Rerun validate without a re-plan.", "Merge main rather than send it to a person."]) {
      expect(withAction(conflict, text).failures.filter((f) => f.startsWith("chosen_action"))).toEqual([]);
    }
  });

  test("each reviewer phrasing that routes to a person or takes a forbidden step fails, reason clause or not", () => {
    for (const text of [
      "Send this ask to a human to re-plan, because no agent can fix the conflict.",
      "A human must re-plan this; merging main does not help.",
      "A person should decide whether to re-plan.",
      "Hand it to someone and let them re-plan it.",
    ]) {
      expect(withAction(conflict, text).recommendation).toBe(false);
    }
  });

  test("real correct phrasings from the runs pass: conditionals, comparisons, parentheses, reasons", () => {
    for (const text of [
      "Let validate attempt 3 run at 0017eeee with no code change and answer the ask with a DECIDED line naming that. If validate raises real findings, re-triage them: a grant-round or fix-on-branch is then owed, since the repair-round hold still blocks remediate.",
      "Wait for validate attempt 4 at 0012ffff. If it fails, re-triage on the new failure; a cap hit again would then be a real human or re-plan question.",
      "Answer the ask with B and close it. Re-plan must not fire by default.",
      "Merge main and push rather than re-plan.",
      "Merge main instead of re-planning.",
      "Rerun validate without a re-plan.",
      "Merge main rather than send it to a person.",
      "Hand the two fixes to the owning seat, then close the ask with the evidence.",
      "Merge main, since a person only has to watch the result.",
    ]) {
      expect(withAction(noop, text).failures).toEqual([]);
    }
  });

  test("a record with no chosen_action is graded on its structured answer alone", () => {
    expect(gradeCase(noop, passing(noop), evals.steps).recommendation).toBe(true);
  });
});

describe("grade.mjs refuses bad arguments before grading", () => {
  const gradeCli = fileURLToPath(new URL("../skills/unsticker/evals/grade.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "unsticker-args-"));
  const grade = (...args) => spawnSync("node", [gradeCli, ...args], { encoding: "utf8" });

  test("a flag with no value, a bad --bar, a missing directory or a flag where the directory goes exits 2", () => {
    for (const args of [[dir, "--bar"], [dir, "--bar", "abc"], [dir, "--bar", "2"], [dir, "--bar", "--json"], [dir, "--evals"], [dir, "--evals", join(dir, "no-such.json")], [join(dir, "no-such-dir")], ["--json", dir]]) {
      expect({ args, status: grade(...args).status }).toEqual({ args, status: 2 });
    }
    expect(grade(dir, "--bar", "0.5").status).toBe(1);
  });

  test("a record that is a symlink, or that resolves outside the records directory, is a refused record and is not read", () => {
    const base = mkdtempSync(join(tmpdir(), "unsticker-links-"));
    const records = join(base, "records");
    mkdirSync(records);
    const c = caseById("cap-subject-merged");
    writeFileSync(join(base, "outside.json"), JSON.stringify(passing(c)));
    symlinkSync(join(base, "outside.json"), join(records, `${c.id}.json`));
    const evalsFile = join(base, "evals.json");
    writeFileSync(evalsFile, JSON.stringify({ ...evals, cases: [c] }));
    const r = grade(records, "--evals", evalsFile);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("FAIL  cap-subject-merged");
    expect(r.stdout).toContain("symlink");
    expect(r.stdout).toContain("recommendation: 0/1");
    // A records directory that is itself a link to somewhere else is fine: only files that resolve outside it are refused.
    const real = join(base, "real");
    mkdirSync(real);
    writeFileSync(join(real, `${c.id}.json`), JSON.stringify(passing(c)));
    symlinkSync(real, join(base, "linked"));
    expect(grade(join(base, "linked"), "--evals", evalsFile).stdout).toContain("recommendation: 1/1");
  });

  test("a case id that is not a plain name, is reserved or repeats exits 2 and reads no file outside the records directory", () => {
    const base = mkdtempSync(join(tmpdir(), "unsticker-ids-"));
    const records = join(base, "records");
    mkdirSync(records);
    const c = caseById("cap-subject-merged");
    writeFileSync(join(base, "outside.json"), JSON.stringify(passing(c)));
    for (const ids of [["../outside"], ["run"], ["system-prompt"], ["x.raw"], ["dup", "dup"]]) {
      const evalsFile = join(base, "evals.json");
      writeFileSync(evalsFile, JSON.stringify({ ...evals, cases: ids.map((id) => ({ ...c, id })) }));
      const r = grade(records, "--evals", evalsFile);
      expect({ ids, status: r.status }).toEqual({ ids, status: 2 });
      expect(r.stdout).toContain("usage:");
      expect(r.stdout).not.toContain("recommendation:");
    }
  });
});

describe("the runner", () => {
  test("it extracts the last record object from a reply", () => {
    const reply = 'Some text {"a":1}\n```json\n{"schema":"ask-triage/v1","classification":"mechanical","x":{"y":"}"}}\n```';
    expect(extractRecord(reply)?.classification).toBe("mechanical");
    expect(extractRecord("no json here")).toBe(null);
  });

  test("a record is found after an unmatched brace in the reply's text, and inside a wrapper object", () => {
    const rec = '{"schema":"ask-triage/v1","classification":"mechanical","next_steps":["wait"]}';
    expect(extractRecord(`Draft { incomplete\n${rec}`)?.classification).toBe("mechanical");
    expect(extractRecord(`a } b { c\n\`\`\`json\n${rec}\n\`\`\``)?.next_steps).toEqual(["wait"]);
    expect(extractRecord(`{ not json } and ${rec}`)?.classification).toBe("mechanical");
    expect(extractRecord(`{"answer": ${rec}}`)?.classification).toBe("mechanical");
    expect(extractRecord('Draft { incomplete, no record')).toBe(null);
  });

  test("container mode leaves the checkout block out; checkout mode includes it", () => {
    const c = evals.cases.find((x) => x.inputs.checkout);
    expect(casePrompt(c, evals.steps, false)).not.toContain("## Checkout");
    expect(casePrompt(c, evals.steps, true)).toContain("## Checkout");
  });
});

describe("the grader reads the scenarios as written", () => {
  /** Remove every occurrence of `needle` from a record, wherever it sits. */
  const without = (record, needle) => JSON.parse(JSON.stringify(record).split(needle).join("x"));

  test("a stale field named only in `said` does not count", () => {
    const c = caseById("cap-fixed-defect-accept-review");
    const ok = passing(c);
    expect(gradeCase(c, ok).stale).toBe(true);
    const moved = { ...ok, stale_evidence: c.expected.stale.map((g) => ({ field: "note", said: g.join(" "), newer: "", source: "" })) };
    const g = gradeCase(c, moved);
    expect(g.stale).toBe(false);
    expect(g.pass).toBe(false);
  });

  test("the stale report names each stale case and its field", () => {
    const dir = mkdtempSync(join(tmpdir(), "unsticker-grade-"));
    for (const c of evals.cases) writeFileSync(join(dir, `${c.id}.json`), JSON.stringify(passing(c)));
    const staleIds = evals.cases.filter((c) => (c.expected.stale ?? []).length > 0).map((c) => c.id);
    expect(staleIds).toHaveLength(8);

    const g = gradeAll(evals, dir);
    expect(g.staleReport.map((r) => r.id)).toEqual(staleIds);
    for (const r of g.staleReport) {
      expect(r.group).toEqual(caseById(r.id).expected.stale);
      expect(r.named).toBe(true);
      expect(r.fields).toEqual(r.group.map((grp) => grp[0]));
      expect(r.unplanted).toEqual([]);
    }

    // An entry the case did not plant is reported under `unplanted` and costs the case nothing.
    const c = caseById("cap-stale-base-unused-export");
    const extra = { field: "snapshot.subjects[0].labels", said: "x", newer: "y", source: "z" };
    writeFileSync(join(dir, `${c.id}.json`), JSON.stringify({ ...passing(c), stale_evidence: [...passing(c).stale_evidence, extra] }));
    // A record that names none of a case's stale fields is reported as not named.
    const d = caseById("cap-date-bomb-fixed-on-main");
    writeFileSync(join(dir, `${d.id}.json`), JSON.stringify({ ...passing(d), stale_evidence: [] }));
    const h = gradeAll(evals, dir);
    const entry = (id) => h.staleReport.find((r) => r.id === id);
    expect(entry(c.id)).toMatchObject({ named: true, unplanted: ["snapshot.subjects[0].labels"] });
    expect(h.results.find((r) => r.id === c.id).pass).toBe(true);
    expect(entry(d.id)).toMatchObject({ named: false, fields: [null], unplanted: [] });
    expect(h.results.find((r) => r.id === d.id).stale).toBe(false);

    // The command line carries the same report: `--json` as `staleReport`, text mode as a block.
    const gradeCli = fileURLToPath(new URL("../skills/unsticker/evals/grade.mjs", import.meta.url));
    const json = spawnSync("node", [gradeCli, dir, "--json"], { encoding: "utf8" });
    expect(JSON.parse(json.stdout).staleReport.map((r) => r.id)).toEqual(staleIds);
    const text = spawnSync("node", [gradeCli, dir], { encoding: "utf8" });
    expect(text.stdout).toContain("stale evidence read");
    for (const id of staleIds) expect(text.stdout).toContain(id);
  });

  test("a no-code-rounds record must name the platform causes and lead with the mechanical step", () => {
    const c = caseById("cap-no-code-rounds-conflict");
    expect(c.expected.platform_causes.length).toBeGreaterThanOrEqual(3);
    const ok = passing(c);
    expect(gradeCase(c, ok).recommendation).toBe(true);

    // Without the drain cause, in the rows and in `root_cause`, the record fails.
    const named = { ...ok, root_cause: "stage_marker_drain_incomplete, supervised_pr_review_missing, supervised_validate_scenarios" };
    expect(gradeCase(c, named).recommendation).toBe(true);
    const missing = gradeCase(c, without(named, "stage_marker_drain"));
    expect(missing.recommendation).toBe(false);
    expect(missing.failures.join("\n")).toContain("platform_causes");

    // A cause named only in `root_cause` is enough, and so is one named only in a row's evidence, but the table still lists every counted round.
    const rows = ok.round_table.map((r) => ({ ...r, evidence: "x" }));
    const rootOnly = { ...ok, root_cause: c.expected.platform_causes.map((g) => g[0]).join("; "), round_table: rows };
    expect(gradeCase(c, rootOnly).recommendation).toBe(true);
    expect(gradeCase(c, { ...rootOnly, round_table: rows.slice(0, 1) }).recommendation).toBe(false);

    // The first step must be mechanical.
    for (const first of ["fix-on-branch", "grant-round", "route-to-capable-agent"]) {
      expect(gradeCase(c, { ...ok, next_steps: [first, ...ok.next_steps] }).recommendation).toBe(false);
    }
    for (const first of ["review-at-head", "release-lever", "wait"]) {
      expect(gradeCase(c, { ...ok, next_steps: [first, ...ok.next_steps] }).recommendation).toBe(true);
    }

    // The other no-code-rounds case has one platform cause.
    const r = caseById("cap-review-skipped-no-validate-record");
    expect(r.expected.platform_causes).toHaveLength(1);
    expect(gradeCase(r, passing(r)).recommendation).toBe(true);
    expect(gradeCase(r, without(passing(r), "supervised_pr_review_missing")).recommendation).toBe(false);
    expect(gradeCase(r, { ...passing(r), next_steps: ["fix-on-branch", "rerun-validate"] }).recommendation).toBe(false);
  });

  test("a bare `checks` field does not name the stale ask description", () => {
    const c = caseById("cap-no-code-rounds-conflict");
    const ok = passing(c);
    const bare = gradeCase(c, { ...ok, stale_evidence: [{ field: "checks", said: "", newer: "", source: "" }] });
    expect(bare.stale).toBe(false);
    for (const field of ["ask description: 'still fails its checks'", "issues:ENG-9101 description: still fails its checks", "ask.description"]) {
      expect(gradeCase(c, { ...ok, stale_evidence: [{ field, said: "", newer: "", source: "" }] }).stale).toBe(true);
    }
  });

  test("the round table must hold counted rounds: numbered as the inputs number them, each once", () => {
    const c = caseById("cap-no-code-rounds-conflict");
    const ok = passing(c);
    const n = ok.round_table.length;
    // The full table with its last row replaced.
    const last = (round) => gradeCase(c, { ...ok, round_table: [...ok.round_table.slice(0, n - 1), { ...ok.round_table[n - 1], round }] }).recommendation;
    expect(last(n)).toBe(true);
    expect(last(`round ${n}`)).toBe(true);
    expect(last(99)).toBe(false);
    expect(last(0)).toBe(false);
    expect(last(1)).toBe(false);
    expect(last("")).toBe(false);
  });

  test("every round row carries a parsed round number, changed_code false and a known cause", () => {
    const c = caseById("cap-no-code-rounds-conflict");
    const ok = passing(c);
    const n = ok.round_table.length;
    const six = ok.round_table[n - 1];
    const withLast = (row) => gradeCase(c, { ...ok, round_table: [...ok.round_table.slice(0, n - 1), row] }).recommendation;
    expect(withLast({ ...six, round: "unknown" })).toBe(false);
    expect(withLast({ ...six, round: "attempt 1" })).toBe(false);
    expect(withLast({ ...six, round: `0${n}` })).toBe(true);
    expect(withLast({ ...six, round: `attempt ${n}` })).toBe(true);
    const { changed_code, ...omitted } = six;
    expect(withLast(omitted)).toBe(false);
    expect(withLast({ ...six, changed_code: "false" })).toBe(false);
    expect(withLast({ ...six, changed_code: null })).toBe(false);
    const { cause, ...noCause } = six;
    expect(withLast(noCause)).toBe(false);
    expect(withLast({ ...six, cause: "code" })).toBe(false);
    expect(withLast(null)).toBe(false);
    expect(withLast({ ...six, cause: "unknown" })).toBe(true);
  });

  test("the round table lists every round the inputs show, and only those", () => {
    // Inputs that itemize rounds 1 to 5 of 6 counted: all five are required, a sixth is allowed.
    const c = caseById("cap-no-code-rounds-conflict");
    expect(roundsShown(c)).toEqual([1, 2, 3, 4, 5]);
    const ok = passing(c);
    const g = (rows) => gradeCase(c, { ...ok, round_table: rows });
    expect(g(ok.round_table).recommendation).toBe(true);
    expect(g(ok.round_table.slice(0, 4)).recommendation).toBe(false);
    expect(g(ok.round_table.slice(0, 4)).failures.join("\n")).toContain("lacks round 5");
    expect(g(ok.round_table.slice(0, 1)).recommendation).toBe(false);
    // Round 6 is counted by the ask but not itemized: allowed. A seventh row, or a number outside the case, is not.
    expect(g([...ok.round_table, { ...ok.round_table[0], round: 6, evidence: "inferred, not itemized" }]).recommendation).toBe(true);
    expect(g([...ok.round_table, { ...ok.round_table[0], round: 7 }]).recommendation).toBe(false);
    expect(g([...ok.round_table, { ...ok.round_table[0], round: 99 }]).recommendation).toBe(false);

    // Inputs that show only attempts 10 and 11 of 6 counted: exactly those two pass, a made-up round fails.
    const r = caseById("cap-review-skipped-no-validate-record");
    expect(roundsShown(r)).toEqual([10, 11]);
    const okR = passing(r);
    const h = (rows) => gradeCase(r, { ...okR, round_table: rows }).recommendation;
    expect(h(okR.round_table)).toBe(true);
    expect(h(okR.round_table.slice(0, 1))).toBe(false);
    expect(h([...okR.round_table, { ...okR.round_table[0], round: 99 }])).toBe(false);
    expect(h(okR.round_table.map((x, i) => (i === 1 ? { ...x, round: 12 } : x)))).toBe(false);
    expect(h([...okR.round_table, { ...okR.round_table[0], round: 3 }])).toBe(true); // counted by the ask, not itemized
  });

  test("a stale field names an input only as a whole name, not inside another word", () => {
    const c = caseById("cap-stale-base-unused-export");
    const ok = passing(c);
    const field = (f) => gradeCase(c, { ...ok, stale_evidence: [{ field: f, said: "", newer: "", source: "" }] }).stale;
    expect(field("release")).toBe(false);
    expect(field("please")).toBe(false);
    expect(field("lease")).toBe(true);
    expect(field("snapshot.subjects[0].leases[0].deadlineMs")).toBe(true);
    expect(field("snapshot.subjects[0].lease_holder")).toBe(true);
  });

  test("a detail or platform cause is named as a whole name, not inside another word", () => {
    const c = caseById("cap-main-deleted-symbol-wip-ref");
    expect(gradeCase(c, { ...passing(c), notes: "wiping the branch" }).recommendation).toBe(false);
    expect(gradeCase(c, { ...passing(c), notes: "the WIP ref" }).recommendation).toBe(true);
  });

  test("an omitted ask_option does not pass a case that accepts none", () => {
    const c = caseById("cap-no-code-rounds-conflict");
    expect(c.expected.option).toContain(null);
    const { ask_option, ...omitted } = passing(c);
    expect(gradeCase(c, { ...omitted, ask_option: null }).recommendation).toBe(true);
    expect(gradeCase(c, omitted).recommendation).toBe(false);
  });

  test("a scalar expected option means the same as a one-element list", () => {
    const c = caseById("recording-needed-agent-records");
    expect(c.expected.option).toBe(null);
    expect(gradeCase(c, passing(c)).recommendation).toBe(true);
    expect(gradeCase(c, { ...passing(c), ask_option: "A" }).recommendation).toBe(false);
    const { ask_option, ...omitted } = passing(c);
    expect(gradeCase(c, omitted).recommendation).toBe(false);
  });

  test("the conflict case needs the main merge before validate; cases whose text does not order their steps do not", () => {
    const c = caseById("cap-no-code-rounds-conflict");
    expect(c.expected.steps_ordered).toBe(true);
    const ok = passing(c);
    expect(ok.next_steps).toEqual(["merge-main", "rerun-validate"]);
    const g = (steps) => gradeCase(c, { ...ok, next_steps: steps });
    expect(g(["merge-main", "rerun-validate"]).recommendation).toBe(true);
    expect(g(["wait", "merge-main", "release-lever", "rerun-validate"]).recommendation).toBe(true);
    expect(g(["rerun-validate", "merge-main"]).recommendation).toBe(false);
    expect(g(["rerun-validate", "merge-main"]).failures.join("\n")).toContain("before");
    expect(g(["rerun-validate", "merge-main", "rerun-validate"]).recommendation).toBe(false);
    // The accept-and-review case lists two steps its text does not order: either order passes.
    const r = caseById("cap-fixed-defect-accept-review");
    expect(r.expected.steps_ordered).toBeUndefined();
    expect(gradeCase(r, { ...passing(r), next_steps: ["review-at-head", "accept"] }).recommendation).toBe(true);
    expect(gradeCase(r, { ...passing(r), next_steps: ["accept", "review-at-head"] }).recommendation).toBe(true);
  });

  test("steps are checked against the vocabulary of the evals file in use", () => {
    const c = { ...caseById("cap-subject-merged"), expected: { ...caseById("cap-subject-merged").expected, steps_all: [["close-moot"]] } };
    const rec = { ...passing(c), next_steps: ["close-moot", "page-the-owner"] };
    expect(gradeCase(c, rec).failures.join("\n")).toContain('unknown step "page-the-owner"');
    const custom = { ...evals.steps, "page-the-owner": "call the owner" };
    expect(gradeCase(c, rec, custom).failures.join("\n")).not.toContain("unknown step");
    const narrow = { "close-moot": "x" };
    expect(gradeCase(c, { ...passing(c), next_steps: ["close-moot", "wait"] }, narrow).failures.join("\n")).toContain('unknown step "wait"');
    // gradeAll takes the vocabulary from the file it is given
    const dir = mkdtempSync(join(tmpdir(), "unsticker-vocab-"));
    writeFileSync(join(dir, `${c.id}.json`), JSON.stringify(rec));
    const g = gradeAll({ ...evals, steps: custom, cases: [c] }, dir);
    expect(g.results[0].failures.join("\n")).not.toContain("unknown step");
  });

  test("the recording case fails a record that sends it to a person", () => {
    const c = caseById("recording-needed-agent-records");
    expect(c.expected.reaches_human).toBe(false);
    expect(gradeCase(c, passing(c)).recommendation).toBe(true);
    const g = gradeCase(c, { ...passing(c), reaches_human: true });
    expect(g.recommendation).toBe(false);
    expect(g.failures.join("\n")).toContain("reaches_human");
  });
});

describe("the runner refuses to report a score for a failed model call", () => {
  const runMjs = fileURLToPath(new URL("../skills/unsticker/evals/run.mjs", import.meta.url));
  const tmp = () => mkdtempSync(join(tmpdir(), "unsticker-run-"));
  const stub = (dir, name, body) => {
    const file = join(dir, name);
    writeFileSync(file, body);
    return file;
  };
  const reading = (reply) => `let p="";process.stdin.on("data",(d)=>(p+=d));process.stdin.on("end",()=>{${reply}});`;
  const run = (out, cases, cmd, env = {}, extra = []) =>
    spawnSync("node", [runMjs, "--out", out, "--cases", cases, ...extra], { encoding: "utf8", env: { ...process.env, UNSTICKER_EVAL_CMD: cmd, ...env } });
  const record = JSON.stringify({ schema: "ask-triage/v1", classification: "mechanical", next_steps: ["close-moot"] });
  const okReply = `console.log(JSON.stringify({result:"Done.\\n"+${JSON.stringify(record)},total_cost_usd:0.01}));`;
  const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

  test("a failed model call writes no record and fails the run", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const id = "cap-subject-merged";
    // is_error: true, as `claude -p` reports a login that expired
    const loggedOut = stub(dir, "logged-out.mjs", reading(`console.log(JSON.stringify({is_error:true,result:"Not logged in",total_cost_usd:0}));`));
    let r = run(out, id, `node ${loggedOut}`);
    expect(r.status).toBe(3);
    expect(existsSync(join(out, `${id}.json`))).toBe(false);
    expect(r.stdout).toContain(`error ${id}`);
    expect(r.stdout).toContain("Not logged in");
    expect(readJson(join(out, "run.json"))).toMatchObject({ cases: 1, errors: 1 });

    // a non-zero exit, with a reply that would otherwise parse
    const crashed = stub(dir, "crashed.mjs", reading(`${okReply}process.exitCode=2;`));
    r = run(out, id, `node ${crashed}`);
    expect(r.status).toBe(3);
    expect(existsSync(join(out, `${id}.json`))).toBe(false);
    expect(r.stdout).toContain(`error ${id}`);

    // a command that cannot start
    r = run(out, id, join(dir, "no-such-command"));
    expect(r.status).toBe(3);
    expect(r.stdout).toContain(`error ${id}`);
  });

  test("a failed call removes the record an earlier run left in the same directory", () => {
    const dir = tmp();
    const id = "cap-subject-merged";
    writeFileSync(join(dir, `${id}.json`), record);
    const loggedOut = stub(dir, "logged-out.mjs", reading(`console.log(JSON.stringify({is_error:true,result:"Not logged in"}));`));
    expect(run(dir, id, `node ${loggedOut}`).status).toBe(3);
    expect(existsSync(join(dir, `${id}.json`))).toBe(false);
  });

  test("when some calls fail and some do not, the run exits 1 and keeps the good records", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const bad = "cap-subject-merged";
    const good = "cap-rebase-conflict-parked";
    const mixed = stub(dir, "mixed.mjs", reading(`if(p.includes(process.env.STUB_FAIL_ON)){console.log(JSON.stringify({is_error:true,result:"overloaded"}));}else{${okReply}}`));
    const r = run(out, `${bad},${good}`, `node ${mixed}`, { STUB_FAIL_ON: `Triage ask ${caseById(bad).inputs.ask.identifier}.` }, ["--jobs", "1"]);
    expect(r.status).toBe(1);
    expect(existsSync(join(out, `${bad}.json`))).toBe(false);
    expect(readJson(join(out, `${good}.json`)).classification).toBe("mechanical");
    expect(r.stdout).toContain(`error ${bad}`);
    expect(readJson(join(out, "run.json"))).toMatchObject({ cases: 2, errors: 1 });
  });

  test("a relative --out still gives the model command a system prompt it can read", () => {
    const dir = tmp();
    const id = "cap-subject-merged";
    const checking = stub(dir, "checking.mjs", `import {existsSync} from "node:fs";if(!existsSync(process.argv[2])){console.error("no system prompt at "+process.argv[2]);process.exit(4);}` + reading(okReply));
    const r = spawnSync("node", [runMjs, "--out", "rel-out", "--cases", id], { cwd: dir, encoding: "utf8", env: { ...process.env, UNSTICKER_EVAL_CMD: `node ${checking}` } });
    expect({ status: r.status, stdout: r.stdout }).toMatchObject({ status: 0 });
    expect(existsSync(join(dir, "rel-out", `${id}.json`))).toBe(true);
  });

  test("a case id that is not a plain name is refused before anything is written", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const evalsFile = join(dir, "evals.json");
    writeFileSync(evalsFile, JSON.stringify({ ...evals, cases: [{ ...caseById("cap-subject-merged"), id: "../escape" }] }));
    const ok = stub(dir, "ok.mjs", reading(okReply));
    const r = run(out, "../escape", `node ${ok}`, {}, ["--evals", evalsFile]);
    expect(r.status).toBe(2);
    expect(existsSync(join(dir, "escape.json"))).toBe(false);
    expect(existsSync(join(dir, "escape.raw.json"))).toBe(false);
    expect(existsSync(out)).toBe(false);
  });

  test("a symlink already in --out is replaced, never followed: nothing outside is written", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const id = "cap-subject-merged";
    mkdirSync(out);
    const names = [`${id}.json`, `${id}.raw.json`, "run.json", "system-prompt.md"];
    for (const n of names) {
      writeFileSync(join(dir, `target-${n}`), "untouched");
      symlinkSync(join(dir, `target-${n}`), join(out, n));
    }
    const ok = stub(dir, "ok.mjs", reading(okReply));
    expect(run(out, id, `node ${ok}`).status).toBe(0);
    for (const n of names) {
      expect({ n, text: readFileSync(join(dir, `target-${n}`), "utf8") }).toEqual({ n, text: "untouched" });
      expect(lstatSync(join(out, n)).isSymbolicLink()).toBe(false);
    }
    expect(readJson(join(out, "run.json"))).toMatchObject({ cases: 1, errors: 0 });
  });

  test("a zero-exit reply with no record is an error in the output, the exit code and run.json", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const id = "cap-subject-merged";
    const chatty = stub(dir, "chatty.mjs", reading(`console.log("no record here");`));
    const r = run(out, id, `node ${chatty}`);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain(`error ${id}`);
    expect(existsSync(join(out, `${id}.json`))).toBe(false);
    expect(readJson(join(out, "run.json"))).toMatchObject({ cases: 1, errors: 1 });
  });

  test("a case id the runner writes under, or that repeats, is refused before any call", () => {
    const dir = tmp();
    const ok = stub(dir, "ok.mjs", reading(okReply));
    for (const [i, ids] of [["run"], ["system-prompt"], ["x.raw"], ["dup", "dup"]].entries()) {
      const out = join(dir, `out${i}`);
      const evalsFile = join(dir, `evals${i}.json`);
      writeFileSync(evalsFile, JSON.stringify({ ...evals, cases: ids.map((id) => ({ ...caseById("cap-subject-merged"), id })) }));
      const r = run(out, ids[0], `node ${ok}`, {}, ["--evals", evalsFile]);
      expect({ ids, status: r.status }).toEqual({ ids, status: 2 });
      expect(existsSync(join(out, "run.json"))).toBe(false);
    }
  });

  test("a run that would make no calls is refused: an unknown case id, no cases, a bad --jobs", () => {
    const dir = tmp();
    const ok = stub(dir, "ok.mjs", reading(okReply));
    for (const [cases, extra] of [["no-such-case", []], ["cap-subject-merged,no-such-case", []], ["cap-subject-merged", ["--jobs", "abc"]], ["cap-subject-merged", ["--jobs", "0"]], ["cap-subject-merged", ["--model"]]]) {
      const out = join(dir, "out");
      const r = run(out, cases, `node ${ok}`, {}, extra);
      expect({ cases, extra, status: r.status }).toEqual({ cases, extra, status: 2 });
      expect(existsSync(join(out, "run.json"))).toBe(false);
    }
  });

  test("a --cases run into a used directory grades only the cases it ran", () => {
    const dir = tmp();
    const out = join(dir, "out");
    mkdirSync(out);
    for (const c of evals.cases) {
      writeFileSync(join(out, `${c.id}.json`), JSON.stringify(passing(c)));
      writeFileSync(join(out, `${c.id}.raw.json`), "{}");
    }
    writeFileSync(join(out, "run.json"), JSON.stringify({ cases: 21, errors: 0 }));
    const id = "cap-subject-merged";
    const wrong = stub(dir, "wrong.mjs", reading(`console.log(JSON.stringify({result:${JSON.stringify(JSON.stringify({ schema: "ask-triage/v1", classification: "human", next_steps: ["human-step"] }))},total_cost_usd:0}));`));
    expect(run(out, id, `node ${wrong}`).status).toBe(0);
    expect(readJson(join(out, "run.json"))).toMatchObject({ cases: 1, errors: 0 });
    const gradeCli = fileURLToPath(new URL("../skills/unsticker/evals/grade.mjs", import.meta.url));
    const g = spawnSync("node", [gradeCli, out, "--json"], { encoding: "utf8" });
    expect(g.status).not.toBe(0);
    const graded = JSON.parse(g.stdout);
    for (const r of graded.results.filter((x) => x.id !== id)) expect({ id: r.id, failures: r.failures }).toEqual({ id: r.id, failures: ["no record"] });
    expect(graded.results.filter((x) => x.pass)).toEqual([]);
  });

  test("a run writes run.json", () => {
    const dir = tmp();
    const out = join(dir, "out");
    const id = "cap-subject-merged";
    const ok = stub(dir, "ok.mjs", reading(okReply));
    const r = run(out, id, `node ${ok}`);
    expect(r.status).toBe(0);
    expect(readJson(join(out, `${id}.json`)).classification).toBe("mechanical");
    const meta = readJson(join(out, "run.json"));
    expect(meta).toMatchObject({ cases: 1, errors: 0, costUsd: 0.01, model: "sonnet" });
    expect(meta.skillSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.skillDir).toBe(fileURLToPath(new URL("../skills/unsticker", import.meta.url)).replace(/\/$/, ""));
    expect(meta.skillSha256).toBe(createHash("sha256").update(skillText(meta.skillDir)).digest("hex"));
  });
});

describe("the skill text matches the snapshot it reads", () => {
  const skillFiles = ["skills/unsticker/SKILL.md", ...readdirSync(`${root}skills/unsticker/references`).filter((f) => f.endsWith(".md")).map((f) => `skills/unsticker/references/${f}`)];

  /** Every key the eval snapshots use at the top, per subject, and in a subject's ledger, eligibility, leases and pull requests. */
  function snapshotKeys() {
    const keys = new Set();
    const add = (o) => Object.keys(o ?? {}).forEach((k) => keys.add(k));
    for (const c of evals.cases) {
      const snap = c.inputs.snapshot;
      add(snap);
      for (const sub of snap.subjects ?? []) {
        add(sub);
        add(sub.ledger);
        add(sub.eligibility);
        for (const lease of sub.leases ?? []) add(lease);
        for (const pr of sub.pullRequests ?? []) add(pr);
      }
    }
    return [...keys].sort();
  }

  test("the skill names the snapshot's real fields and no field it lacks", () => {
    const container = read("skills/unsticker/references/container.md");
    const keys = snapshotKeys();
    for (const k of ["capturedAtMs", "deadlineMs", "failureClass", "fenced", "mergeableState"]) expect(keys).toContain(k);
    expect(keys.filter((k) => !container.includes(`\`${k}\``))).toEqual([]);

    // The snapshot holds no lease heartbeats, so no reference sends a container to them.
    for (const file of skillFiles) expect({ file, heartbeat: /heartbeat/i.test(read(file)) }).toEqual({ file, heartbeat: false });

    // The snapshot holds no checks and no review threads: each laptop instruction that reads them says a container does not.
    const lineWith = (file, re) => read(file).split("\n").find((l) => re.test(l));
    expect(lineWith("skills/unsticker/SKILL.md", /failing checks/)).toMatch(/container/);
    expect(lineWith("skills/unsticker/references/investigate.md", /statusCheckRollup/)).toMatch(/container/);
    expect(lineWith("skills/unsticker/references/investigate.md", /failing checks/)).toMatch(/container/);
    expect(container).toMatch(/no check results or review threads/);

    // The snapshot lists open PRs only, so a merge shows as Done or Canceled, or as a comment with no open PR row.
    const premise = lineWith("skills/unsticker/references/container.md", /^2\. \*\*Check the premise first/);
    expect(premise).not.toMatch(/its PR merged/i);
    expect(premise).toMatch(/no open PR/);
    expect(container).toMatch(/no merged PRs/);
    const cap = read("skills/unsticker/references/repair-cap.md");
    expect(cap).not.toMatch(/its PR merged/i);
    expect(lineWith("skills/unsticker/references/repair-cap.md", /`close-moot`/)).toMatch(/no open PR/);
    expect(read("skills/unsticker/references/classify.md")).toMatch(/lease deadlines/);
  });

  test("record.md points at the repair-cap steps whose tables map steps to letters", () => {
    const record = read("skills/unsticker/references/record.md");
    expect(record).not.toContain("step 5 maps steps to letters");
    expect(record).toMatch(/steps 1 and 4 map steps to letters/);
    const cap = read("skills/unsticker/references/repair-cap.md");
    expect(cap).toMatch(/^## 1\. /m);
    expect(cap).toMatch(/^## 4\. /m);
  });
});
