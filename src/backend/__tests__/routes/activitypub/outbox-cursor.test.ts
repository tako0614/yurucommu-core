import { expect, test } from "bun:test";

import { __outboxCursorInternals } from "../../../routes/activitypub/outbox.ts";

const { encodeCursor, decodeCursor, MAX_PAGE_LIMIT } = __outboxCursorInternals;

test("encodeCursor / decodeCursor round-trip preserves the tuple", () => {
  const value = {
    createdAt: "2026-03-21T12:34:56.789Z",
    id: "https://remote.example/activities/abc-123",
  };
  const encoded = encodeCursor(value);
  // The encoded form must be opaque (no obvious createdAt prefix).
  expect(!encoded.includes("2026")).toBeTruthy();
  const decoded = decodeCursor(encoded);
  expect(decoded).toEqual(value);
});

test("decodeCursor returns null for invalid / empty inputs", () => {
  expect(decodeCursor(undefined)).toEqual(null);
  expect(decodeCursor("")).toEqual(null);
  expect(decodeCursor("not-base64-!!")).toEqual(null);
  // Valid base64 but malformed payload (no NUL separator).
  expect(decodeCursor(btoa("no-separator"))).toEqual(null);
});

test("UTF-8 cursors retain the existing wire representation", () => {
  const value = {
    createdAt: "2026-03-21T12:34:56.789Z",
    id: "https://日本語.example/users/さくら1",
  };
  const wire =
    "MjAyNi0wMy0yMVQxMjozNDo1Ni43ODlaAGh0dHBzOi8v5pel5pys6KqeLmV4YW1wbGUvdXNlcnMv44GV44GP44KJMQ";
  expect(encodeCursor(value)).toBe(wire);
  expect(decodeCursor(wire)).toEqual(value);
});

test("decodeCursor rejects empty tuple fields and invalid UTF-8", () => {
  expect(decodeCursor("AGE")).toBeNull();
  expect(decodeCursor("YQA")).toBeNull();
  expect(decodeCursor("YQD/")).toBeNull();
});

test("MAX_PAGE_LIMIT is bounded at 100", () => {
  expect(MAX_PAGE_LIMIT).toEqual(100);
});
