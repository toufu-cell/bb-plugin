import assert from "node:assert/strict";
import { test } from "node:test";
import { createForkStore } from "../lib/fork-store.ts";

const FORK = "thr_fork";
const SNAPSHOT = {
    target: { id: "thr_source", title: "元の会話", archived: false },
    notes: { olderOmitted: false, truncatedCount: 0, runningExcluded: false },
    body: "初期値",
};

// BB recreates the tab's form when the person switches tabs, so a reopened
// form only sees what the store kept.
test("a reopened form cannot start a second send while one is in flight", () => {
    const store = createForkStore();

    assert.equal(store.beginSend(FORK, "送る本文", SNAPSHOT), true);
    assert.equal(store.get(FORK).saved.text, "送る本文");
    assert.equal(store.beginSend(FORK, "送る本文", SNAPSHOT), false);

    store.finishSend(FORK, "送る本文", null);
    assert.equal(store.get(FORK).sendingText, null);
    assert.equal(store.get(FORK).sentText, "送る本文");
    assert.equal(store.get(FORK).saved, null);
    assert.equal(store.beginSend(FORK, "もう一度送る本文", SNAPSHOT), true);
});

test("rebuilding the draft preserves the sent text of an unedited draft", () => {
    const store = createForkStore();

    assert.equal(store.beginSend(FORK, SNAPSHOT.body, SNAPSHOT), true);
    store.finishSend(FORK, SNAPSHOT.body, null);
    assert.equal(store.get(FORK).saved, null);

    store.loaded(FORK);
    assert.equal(store.get(FORK).sentText, SNAPSHOT.body);
});

test("a finished send keeps newer saved text and a failed send keeps the text", () => {
    const store = createForkStore();

    store.beginSend(FORK, "古い本文", SNAPSHOT);
    store.edit(FORK, "新しい本文", SNAPSHOT);
    store.finishSend(FORK, "古い本文", null);
    assert.equal(store.get(FORK).saved.text, "新しい本文");

    store.beginSend(FORK, "新しい本文", SNAPSHOT);
    store.finishSend(FORK, "新しい本文", "送れませんでした");
    assert.equal(store.get(FORK).saved.text, "新しい本文");
    assert.equal(store.get(FORK).error, "送れませんでした");
});

test("unedited or emptied text is not kept, so the next open builds a fresh draft", () => {
    const store = createForkStore();

    store.edit(FORK, "編集した本文", SNAPSHOT);
    assert.deepEqual(store.get(FORK).saved, { text: "編集した本文", snapshot: SNAPSHOT });
    store.edit(FORK, " \n", SNAPSHOT);
    assert.equal(store.get(FORK).saved, null);
    store.edit(FORK, "初期値", SNAPSHOT);
    assert.equal(store.get(FORK).saved, null);
});
