import { describe, expect, it } from "bun:test";
import { lookUpSessionId, type SessionRef, shortSessionId } from "../src/session-id.ts";

const LOGIN = "1a2b3c4d-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
const RETRY = "1a2b9f8e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
const AUTH = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

const refIn =
  (folder: string) =>
  (id: string): SessionRef => ({
    id,
    path: `/home/.coding-agent/sessions/${folder}/2026-12-02T10-43-07-910Z_${id}.jsonl`,
  });
const shop = refIn("shop-30e2dbfba9ad");
const other = refIn("other-5c6d7e8f9a0b");

function lookUp(
  given: string,
  scopes: { thisRoot?: SessionRef[]; otherRoots?: SessionRef[]; anyRoot?: boolean } = {},
) {
  return lookUpSessionId(given, {
    thisRoot: scopes.thisRoot ?? [],
    otherRoots: () => scopes.otherRoots ?? [],
    anyRoot: scopes.anyRoot ?? true,
  });
}

describe("looking up a --session id in one Repository Root", () => {
  it("finds the one Session whose id starts with it, matched without case", () => {
    expect(lookUp("1A2B3", { thisRoot: [shop(AUTH), shop(LOGIN), shop(RETRY)] })).toEqual({
      kind: "found",
      ref: shop(LOGIN),
    });
  });

  it("takes a full id over the longer ids it starts", () => {
    expect(lookUp("1A2B3C4D", { thisRoot: [shop(LOGIN), shop("1a2b3c4d")] })).toEqual({
      kind: "found",
      ref: shop("1a2b3c4d"),
    });
  });

  it("lists every Session it starts when there are several", () => {
    expect(lookUp("1a2b", { thisRoot: [shop(LOGIN), shop(AUTH), shop(RETRY)] })).toEqual({
      kind: "ambiguous",
      refs: [shop(LOGIN), shop(RETRY)],
    });
  });

  it("finds nothing when no id starts with it", () => {
    expect(lookUp("0c1d", { thisRoot: [shop(LOGIN), shop(AUTH)] })).toEqual({ kind: "none" });
  });
});

describe("looking up a --session id without a root flag", () => {
  const third = refIn("third-0a1b2c3d4e5f");

  it("looks in every other Repository Root when this one has no match", () => {
    expect(
      lookUp("1a2b", { thisRoot: [shop(AUTH)], otherRoots: [third(AUTH), other(LOGIN)] }),
    ).toEqual({
      kind: "found",
      ref: other(LOGIN),
    });
  });

  it("takes this Repository Root's match, even a prefix over another root's full id", () => {
    expect(lookUp("1a2b", { thisRoot: [shop(RETRY)], otherRoots: [other(LOGIN)] })).toEqual({
      kind: "found",
      ref: shop(RETRY),
    });
    expect(lookUp("1a2b", { thisRoot: [shop("1a2b-0001")], otherRoots: [other("1a2b")] })).toEqual({
      kind: "found",
      ref: shop("1a2b-0001"),
    });
  });

  it("judges ambiguity across every other Repository Root when this one has no match", () => {
    expect(
      lookUp("1a2b", { thisRoot: [shop(AUTH)], otherRoots: [other(LOGIN), third(RETRY)] }),
    ).toEqual({ kind: "ambiguous", refs: [other(LOGIN), third(RETRY)] });
  });

  it("finds nothing when no Repository Root has a match", () => {
    expect(lookUp("1a2b", { thisRoot: [shop(AUTH)], otherRoots: [other(AUTH)] })).toEqual({
      kind: "none",
    });
  });
});

describe("looking up a --session id with a root flag", () => {
  it("names the Sessions under other Repository Roots without opening them", () => {
    expect(
      lookUp("1a2b", { thisRoot: [shop(AUTH)], otherRoots: [other(LOGIN)], anyRoot: false }),
    ).toEqual({ kind: "elsewhere", refs: [other(LOGIN)] });
  });

  it("finds this Repository Root's Session over another root's", () => {
    expect(
      lookUp("1a2b", { thisRoot: [shop(RETRY)], otherRoots: [other(LOGIN)], anyRoot: false }),
    ).toEqual({ kind: "found", ref: shop(RETRY) });
  });

  it("finds nothing when no Repository Root has a match", () => {
    expect(lookUp("1a2b", { otherRoots: [other(AUTH)], anyRoot: false })).toEqual({ kind: "none" });
  });
});

describe("the short id of a Session", () => {
  it("is its first 8 characters when no other id starts with them", () => {
    expect(shortSessionId(LOGIN, [AUTH, LOGIN, RETRY])).toBe("1a2b3c4d");
  });

  it("grows until no other id starts with it, matched without case", () => {
    expect(shortSessionId(LOGIN, [AUTH, "1A2B3C4D-4C9E-4E5F-9A6B-7C8D9E0F1A2B"])).toBe(
      "1a2b3c4d-4c1",
    );
  });

  it("is the whole id when another id starts with all of it", () => {
    expect(shortSessionId("1a2b3c4d-4c1d", ["1a2b3c4d-4c1d-0001"])).toBe("1a2b3c4d-4c1d");
  });
});
