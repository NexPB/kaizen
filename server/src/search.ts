type Clause = { sql: string; params: (string | number)[] };

const STATES: Record<string, Clause> = {
  open: { sql: "state = 'OPEN'", params: [] },
  closed: { sql: "state = 'CLOSED'", params: [] },
  merged: { sql: "state = 'MERGED'", params: [] },
  draft: { sql: "is_draft = 1", params: [] },
};

function like(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function qualifier(key: string, value: string): Clause | null {
  switch (key) {
    case "repo": {
      const [owner, repo] = value.includes("/") ? value.split("/", 2) : [null, value];
      return owner === null
        ? { sql: "repo = ? COLLATE NOCASE", params: [value] }
        : { sql: "owner = ? COLLATE NOCASE AND repo = ? COLLATE NOCASE", params: [owner, repo!] };
    }
    case "owner":
    case "org":
      return { sql: "owner = ? COLLATE NOCASE", params: [value] };
    case "author":
      return { sql: "author = ? COLLATE NOCASE", params: [value] };
    case "is":
      return STATES[value.toLowerCase()] ?? null;
    default:
      return null;
  }
}

/**
 * The SQL condition on `pull_requests` for a GitHub-style search: `repo:owner/name` or `repo:name`, `owner:` (or
 * `org:`), `author:`, `is:open|closed|merged|draft`, `#123`, and words the title contains; quotes group words.
 * A bare number matches the PR's number or its title. Terms are ANDed, values of one qualifier ORed;
 * an unknown qualifier is searched as text. An empty search is `1`.
 */
export function searchCondition(search: string): Clause {
  const groups = new Map<string, Clause[]>();
  const add = (key: string, clause: Clause) => groups.set(key, [...(groups.get(key) ?? []), clause]);
  for (const [, key, quotedValue, value, quoted, word] of search.matchAll(/(\w+):(?:"([^"]*)"|(\S+))|"([^"]*)"|(\S+)/g)) {
    const qualified = key && qualifier(key.toLowerCase(), quotedValue ?? value!);
    if (qualified) {
      add(key!.toLowerCase(), qualified);
      continue;
    }
    const text = key ? `${key}:${quotedValue ?? value}` : (quoted ?? word!);
    const number = /^(#)?(\d+)$/.exec(text);
    add(
      `text:${text}`,
      number?.[1]
        ? { sql: "number = ?", params: [Number(number[2])] }
        : number
          ? { sql: "(number = ? OR title LIKE ? ESCAPE '\\')", params: [Number(number[2]), like(text)] }
          : { sql: "title LIKE ? ESCAPE '\\'", params: [like(text)] },
    );
  }
  const clauses = [...groups.values()].map((ors) => ({
    sql: ors.length === 1 ? ors[0]!.sql : `(${ors.map((c) => `(${c.sql})`).join(" OR ")})`,
    params: ors.flatMap((c) => c.params),
  }));
  return clauses.length === 0
    ? { sql: "1", params: [] }
    : { sql: clauses.map((c) => `(${c.sql})`).join(" AND "), params: clauses.flatMap((c) => c.params) };
}
