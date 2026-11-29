import { describe, expect, it } from "vitest";
import { createLensDemoData } from "../data/demo/fixtures";
import { findingKey, inboxRows } from "./inbox";
import { isFindingUnread, markFindingsRead, readFindingState } from "./readFindings";

const rows = inboxRows(createLensDemoData().lenses);
const row = rows[0];

describe("unread findings", () => {
  it("marks viewed evidence read and restores it from browser storage", () => {
    expect(isFindingUnread(row, {})).toBe(true);
    const read = markFindingsRead({}, row.sources);
    expect(isFindingUnread(row, readFindingState(JSON.stringify(read)))).toBe(false);
    expect(isFindingUnread(rows[1], read)).toBe(true);
  });

  it("makes a finding unread again when it has newer evidence", () => {
    const read = markFindingsRead({}, row.sources);
    const updated = { ...row, sources: row.sources.map(({ lens, finding }) => ({
      lens,
      finding: { ...finding, last_seen: new Date(Date.parse(finding.last_seen) + 1000).toISOString() },
    })) };
    expect(isFindingUnread(updated, read)).toBe(true);
    expect(isFindingUnread(updated, markFindingsRead(read, updated.sources))).toBe(false);
  });

  it("keeps a grouped finding unread until all sources are viewed", () => {
    const sources = [...row.sources, { ...row.sources[0], lens: { ...row.sources[0].lens, id: "additional-review" } }];
    const grouped = { ...row, sources };
    const partial = markFindingsRead({}, row.sources);
    expect(isFindingUnread(grouped, partial)).toBe(true);
    const read = markFindingsRead(partial, sources.slice(-1));
    expect(isFindingUnread(grouped, read)).toBe(false);
    expect(isFindingUnread({ ...grouped, sources: [...sources].reverse() }, read)).toBe(false);
    expect(read[findingKey(row.sources[0].lens, row.sources[0].finding)]).toBe(row.sources[0].finding.last_seen);
  });

  it.each(["invalid", "null", "[]", "42"])("recovers from invalid saved data (%s)", (value) => {
    expect(readFindingState(value)).toEqual({});
  });

  it("retains valid read markers while ignoring malformed entries", () => {
    expect(readFindingState('{"read":"version","broken":42}')).toEqual({ read: "version" });
  });
});
