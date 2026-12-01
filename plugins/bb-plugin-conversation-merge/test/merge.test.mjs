import assert from "node:assert/strict";
import { test } from "node:test";
import { archiveMergedFork, loadMergeDraft, MergeError, sendMerge } from "../lib/merge.ts";

const FORK = "thr_fork";
const SOURCE = "thr_source";
const START_SEQ = 7;

function thread(id, overrides = {}) {
    return {
        id,
        environmentId: "env_shared",
        title: id === SOURCE ? "元の会話" : "分岐",
        titleFallback: null,
        status: "idle",
        originKind: id === FORK ? "fork" : null,
        sourceThreadId: id === FORK ? SOURCE : null,
        archivedAt: null,
        deletedAt: null,
        ...overrides,
    };
}

function userRow(seq, turnId, text, overrides = {}) {
    return {
        id: `row-${seq}`,
        kind: "conversation",
        role: "user",
        initiator: "user",
        text,
        turnId,
        sourceSeqStart: seq,
        sourceSeqEnd: seq,
        turnRequest: { status: "accepted" },
        ...overrides,
    };
}

function replyRow(seq, turnId, text) {
    return {
        id: `row-${seq}`,
        kind: "conversation",
        role: "assistant",
        text,
        turnId,
        sourceSeqStart: seq - 1,
        sourceSeqEnd: seq,
        turnRequest: null,
    };
}

/**
 * A fake of the SDK thread API. `itemTypes` maps the seq that closes an
 * assistant row to the item type BB recorded there.
 */
function fakeThreads({
    threads, startSeq = START_SEQ, turns = [], pages, itemTypes = {},
    delivery = "queued", unarchivedDescendantCount = 0,
}) {
    const sends = [];
    const summaries = [];
    const archives = [];
    const api = {
        sends,
        summaries,
        archives,
        async get({ threadId }) {
            const found = threads[threadId];
            // BB's HTTP client rejects a missing or deleted thread like this.
            if (found === undefined) throw Object.assign(new Error("HTTP 404"), { code: "thread_not_found" });
            if (found instanceof Error) throw found;
            return found;
        },
        async send(args) {
            sends.push(args);
            return { delivery };
        },
        async childSummary(args) {
            summaries.push(args);
            return { unarchivedDescendantCount };
        },
        async archive(args) {
            archives.push(args);
            return { ok: true, archivedThreadIds: [args.threadId] };
        },
        async timeline({ beforeAnchorId }) {
            return beforeAnchorId === undefined ? pages[0] : pages.find((p) => p.id === beforeAnchorId);
        },
        events: {
            async list({ types: [type], afterSeq, beforeSeq }) {
                if (type === "client/thread/start") {
                    return startSeq === null ? [] : [{ seq: startSeq, type, scope: { kind: "thread" }, data: {} }];
                }
                if (type === "turn/completed") {
                    return turns
                        .filter((t) => t.seq > Number(afterSeq))
                        .map((t) => ({ seq: t.seq, type, scope: { kind: "turn", turnId: t.turnId }, data: { status: t.status } }));
                }
                const seq = Number(afterSeq) + 1;
                assert.equal(Number(beforeSeq), seq + 1);
                const itemType = itemTypes[seq];
                return itemType === undefined ? [] : [{ seq, type, scope: { kind: "turn" }, data: { item: { type: itemType } } }];
            },
        },
    };
    return api;
}

function page(rows, older = null, contextBoundarySeq = null) {
    return {
        rows,
        contextBoundarySeq,
        timelinePage: {
            olderCursor: older === null ? null : { anchorId: older.id, anchorSeq: older.seq },
            olderRowsSourceSeqEnd: older === null ? null : older.end,
        },
    };
}

test("the draft holds only the fork's own completed exchanges, oldest first", async () => {
    const rows = [
        // Inherited from the source before the fork started.
        userRow(1, null, "継承した質問"),
        replyRow(4, "t-inherited", "継承した返信"),
        // Fork turn 1: a user prompt, an earlier reply and the final reply.
        userRow(14, "t1", "分岐の質問1"),
        replyRow(18, "t1", "途中の返信"),
        replyRow(22, "t1", "分岐の返信1"),
        // Notices and rejected steers in a completed turn stay out.
        userRow(23, "t1", "子スレッドの通知", { initiator: "system" }),
        userRow(24, "t1", "別スレッドからの依頼", { initiator: "agent" }),
        userRow(25, "t1", "拒否された追加入力", { turnRequest: { status: "rejected" } }),
        // Fork turn 2: its last assistant row is a legacy system event.
        userRow(28, "t2", "分岐の質問2"),
        replyRow(35, "t2", "分岐の返信2"),
        replyRow(37, "t2", "旧形式のシステムイベント"),
        // A failed turn and a turn still running.
        userRow(40, "t3", "失敗したターンの質問"),
        replyRow(42, "t3", "失敗したターンの返信"),
        userRow(50, "t4", "応答中の質問"),
        replyRow(52, "t4", "応答中の返信"),
    ];
    const threads = fakeThreads({
        threads: { [FORK]: thread(FORK, { status: "active" }), [SOURCE]: thread(SOURCE) },
        turns: [
            { seq: 5, turnId: "t-inherited", status: "completed" },
            { seq: 26, turnId: "t1", status: "completed" },
            { seq: 39, turnId: "t2", status: "completed" },
            { seq: 45, turnId: "t3", status: "failed" },
        ],
        pages: [page(rows)],
        itemTypes: { 4: "agentMessage", 18: "agentMessage", 22: "agentMessage", 35: "agentMessage", 42: "agentMessage", 52: "agentMessage" },
    });

    const draft = await loadMergeDraft(threads, FORK);

    assert.equal(draft.kind, "ready");
    assert.deepEqual(draft.target, { id: SOURCE, title: "元の会話", archived: false });
    assert.equal(
        draft.body,
        [
            "分岐した会話のやり取りです",
            "ユーザー:\n分岐の質問1",
            "アシスタント:\n分岐の返信1",
            "ユーザー:\n分岐の質問2",
            "アシスタント:\n分岐の返信2",
        ].join("\n\n"),
    );
    assert.deepEqual(draft.notes, { olderOmitted: false, truncatedCount: 0, runningExcluded: true });
});

test("without the fork start event the draft is left empty for manual input", async () => {
    const threads = fakeThreads({
        threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) },
        startSeq: null,
        pages: [page([userRow(1, "t1", "継承か分岐か不明な質問")])],
    });

    const draft = await loadMergeDraft(threads, FORK);

    assert.equal(draft.body, "");
});

test("the draft reports older pages and long messages it left out", async () => {
    const long = "あ".repeat(5000);
    const pages = [];
    // Every page still ends after the fork start, so paging stops at the cap.
    for (let index = 0; index < 6; index += 1) {
        const seq = 1000 - index * 100;
        pages.push({
            id: `p${index}`,
            ...page([userRow(seq, "t1", index === 0 ? long : `古い質問${index}`)], {
                id: `p${index + 1}`,
                seq: seq - 1,
                end: seq - 50,
            }),
        });
    }
    const threads = fakeThreads({
        threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) },
        turns: [{ seq: 1001, turnId: "t1", status: "completed" }],
        pages,
    });

    const draft = await loadMergeDraft(threads, FORK);

    assert.equal(draft.notes.olderOmitted, true);
    assert.equal(draft.notes.truncatedCount, 1);
    assert.ok(draft.body.includes("…（以下省略）"));
    assert.ok(!draft.body.includes("古い質問5"));
});

// BB hides rows before a context clear unless the person keeps that history.
// Completed fork turns then exist on both sides of the boundary while the
// timeline returns no older cursor.
for (const { name, hidden } of [
    { name: "reports fork turns hidden by a context clear", hidden: true },
    { name: "does not report turns that a context clear left visible", hidden: false },
]) {
    test(`the draft ${name}`, async () => {
        const beforeClear = [userRow(14, "t1", "クリア前の質問"), replyRow(18, "t1", "クリア前の返信")];
        const afterClear = [userRow(30, "t2", "クリア後の質問"), replyRow(34, "t2", "クリア後の返信")];
        const threads = fakeThreads({
            threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) },
            turns: [
                { seq: 20, turnId: "t1", status: "completed" },
                { seq: 36, turnId: "t2", status: "completed" },
            ],
            pages: [page(hidden ? afterClear : [...beforeClear, ...afterClear], null, 25)],
            itemTypes: { 18: "agentMessage", 34: "agentMessage" },
        });

        const draft = await loadMergeDraft(threads, FORK);

        assert.equal(draft.notes.olderOmitted, hidden);
        assert.equal(draft.body.includes("クリア後の返信"), true);
        assert.equal(draft.body.includes("クリア前の返信"), !hidden);
    });
}

test("a missing source gives its own state, and other read failures still reject", async () => {
    const missing = fakeThreads({ threads: { [FORK]: thread(FORK) } });
    assert.deepEqual(await loadMergeDraft(missing, FORK), { kind: "target-missing" });

    const offline = fakeThreads({ threads: { [FORK]: thread(FORK), [SOURCE]: new Error("network") } });
    await assert.rejects(loadMergeDraft(offline, FORK), /network/);
});

const MERGE_REQUEST = { forkThreadId: FORK, targetThreadId: SOURCE, text: "  編集した本文\n" };

for (const delivery of ["sent", "queued"]) {
    test(`a ${delivery} merge sends the text to its source once and archives only the fork`, async () => {
        const threads = fakeThreads({ threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) }, delivery });

        const sent = await sendMerge(threads, MERGE_REQUEST);
        assert.equal(sent.delivery, delivery);
        assert.deepEqual(threads.archives, []);
        assert.equal(await archiveMergedFork(threads, sent), "archived");

        assert.deepEqual(threads.sends, [
            {
                threadId: SOURCE,
                mode: "queue-if-active",
                input: [{ type: "text", text: "編集した本文", mentions: [] }],
                senderThreadId: FORK,
            },
        ]);
        assert.deepEqual(threads.summaries, [{ threadId: FORK }]);
        assert.deepEqual(threads.archives, [{ threadId: FORK }]);
    });
}

test("a rejected send leaves the fork unarchived", async () => {
    const threads = fakeThreads({ threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) } });
    threads.send = async () => {
        throw new Error("send rejected");
    };

    await assert.rejects(sendMerge(threads, MERGE_REQUEST), /send rejected/);
    assert.deepEqual(threads.summaries, []);
    assert.deepEqual(threads.archives, []);
});

test("a merge sends the text and keeps a fork in a different environment", async () => {
    const threads = fakeThreads({
        threads: { [FORK]: thread(FORK, { environmentId: "env_fork" }), [SOURCE]: thread(SOURCE) },
    });

    const sent = await sendMerge(threads, MERGE_REQUEST);

    assert.equal(await archiveMergedFork(threads, sent), "different-environment");
    assert.equal(threads.sends.length, 1);
    assert.deepEqual(threads.summaries, []);
    assert.deepEqual(threads.archives, []);
});

test("a merge keeps a fork with an unarchived descendant", async () => {
    const threads = fakeThreads({
        threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) },
        unarchivedDescendantCount: 1,
    });

    const sent = await sendMerge(threads, MERGE_REQUEST);

    assert.equal(await archiveMergedFork(threads, sent), "children");
    assert.deepEqual(threads.archives, []);
});

for (const method of ["childSummary", "archive"]) {
    test(`a merge reports an archive failure when ${method} rejects after delivery`, async () => {
        const threads = fakeThreads({ threads: { [FORK]: thread(FORK), [SOURCE]: thread(SOURCE) } });
        const call = threads[method];
        threads[method] = async (args) => {
            await call(args);
            throw new Error(`${method} failed`);
        };

        const sent = await sendMerge(threads, MERGE_REQUEST);

        assert.equal(await archiveMergedFork(threads, sent), "failed");
        assert.equal(threads.sends.length, 1);
        assert.deepEqual(threads.archives, method === "archive" ? [{ threadId: FORK }] : []);
    });
}

for (const { name, text = "本文", fork = {}, source = {}, code } of [
    { name: "empty text", text: " \n ", code: "empty" },
    { name: "an archived fork", fork: { archivedAt: 1 }, code: "fork-unavailable" },
    { name: "a fork pointing elsewhere", fork: { sourceThreadId: "thr_other" }, code: "relation-changed" },
    { name: "an archived source", source: { archivedAt: 1 }, code: "target-unavailable" },
    { name: "a deleted source", source: { deletedAt: 1 }, code: "target-unavailable" },
]) {
    test(`sendMerge sends nothing for ${name}`, async () => {
        const threads = fakeThreads({ threads: { [FORK]: thread(FORK, fork), [SOURCE]: thread(SOURCE, source) } });

        await assert.rejects(
            sendMerge(threads, { forkThreadId: FORK, targetThreadId: SOURCE, text }),
            (error) => error instanceof MergeError && error.code === code,
        );
        assert.deepEqual(threads.sends, []);
    });
}

test("sendMerge sends nothing when the source is gone", async () => {
    const threads = fakeThreads({ threads: { [FORK]: thread(FORK) } });

    await assert.rejects(
        sendMerge(threads, { forkThreadId: FORK, targetThreadId: SOURCE, text: "本文" }),
        (error) => error instanceof MergeError && error.code === "target-unavailable",
    );
    assert.deepEqual(threads.sends, []);
});
