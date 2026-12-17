// case-ids.mjs — the one check on case ids that run.mjs and grade.mjs share. A case id becomes a
// file name next to the records (<id>.json), so it has to be a plain name the runner does not
// write under itself, and used once.

const RESERVED = new Set(["run", "system-prompt"]);

/** The ids in `cases` that are not unique plain names (letters, digits, - and _) or that the runner reserves. */
export function unsafeCaseIds(cases) {
  const ids = cases.map((c) => String(c.id));
  return cases.filter((c, i) => !/^[\w-]+$/.test(String(c.id)) || RESERVED.has(String(c.id)) || ids.indexOf(String(c.id)) !== i).map((c) => c.id);
}

/** The usage line naming the ids that failed, or null when every id is fine. */
export function caseIdProblem(cases) {
  const bad = unsafeCaseIds(cases);
  return bad.length ? `case ids must be unique plain names (letters, digits, - and _), not run or system-prompt: ${bad.map((id) => JSON.stringify(id)).join(", ")}` : null;
}
