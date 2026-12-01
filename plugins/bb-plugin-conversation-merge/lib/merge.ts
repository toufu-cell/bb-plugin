// The module depends only on the narrow thread API below, so tests can pass a
// fake and app.tsx passes `useSdk().threads`. Node runs it with type
// stripping, so it keeps to erasable TypeScript syntax.
import type { PluginBoundThreadsArea } from "@get-bb/plugin-sdk/app";

/** Most recent completed fork turns placed in the draft. */
const MAX_TURNS = 20;
/** Characters kept from one message before it is cut. */
const MAX_ENTRY_CHARS = 4000;
/** Older timeline pages read while looking for the fork's first turn. */
const MAX_TIMELINE_PAGES = 5;
/** Server-side ceiling for one events.list call in BB 0.50.1. */
const EVENTS_PAGE_LIMIT = 100;
/** Earlier replies of one turn checked when its last one is not a normal reply. */
const MAX_REPLY_CHECKS = 3;

const DRAFT_HEADER = "分岐した会話のやり取りです";
const USER_LABEL = "ユーザー:";
const ASSISTANT_LABEL = "アシスタント:";
const TRUNCATION_MARK = "…（以下省略）";

interface ThreadLike {
    id: string;
    environmentId: string | null;
    title: string | null;
    titleFallback: string | null;
    status: string;
    originKind: string | null;
    sourceThreadId: string | null;
    archivedAt: number | null;
    deletedAt: number | null;
}

/** BB's raw thread event, discriminated by `type`. */
type ThreadEvent = Awaited<ReturnType<PluginBoundThreadsArea["events"]["list"]>>[number];

interface TimelineRowLike {
    id: string;
    kind: string;
    role?: string;
    initiator?: string;
    text?: string;
    turnId: string | null;
    sourceSeqStart: number;
    sourceSeqEnd: number;
    turnRequest?: { status: string } | null;
    children?: readonly TimelineRowLike[] | null;
}

interface TimelinePageLike {
    rows: readonly TimelineRowLike[];
    /** Seq of the latest context clear; BB can hide rows before it. */
    contextBoundarySeq: number | null;
    timelinePage: {
        olderCursor: { anchorId: string; anchorSeq: number } | null;
        olderRowsSourceSeqEnd: number | null;
    };
}

type Delivery = Awaited<ReturnType<PluginBoundThreadsArea["send"]>>["delivery"];

/** The subset of `useSdk().threads` this plugin calls. */
export interface MergeThreadsApi extends Pick<PluginBoundThreadsArea, "archive" | "childSummary"> {
    get(args: { threadId: string; signal?: AbortSignal }): Promise<ThreadLike>;
    send(args: {
        threadId: string;
        mode: "queue-if-active";
        input: [{ type: "text"; text: string; mentions: [] }];
        senderThreadId: string;
    }): Promise<{ delivery: Delivery }>;
    timeline(args: {
        threadId: string;
        includeNestedRows: "true";
        beforeAnchorId?: string;
        beforeAnchorSeq?: string;
        signal?: AbortSignal;
    }): Promise<TimelinePageLike>;
    events: {
        list(args: {
            threadId: string;
            types: readonly ["client/thread/start" | "turn/completed" | "item/completed"];
            order?: "asc" | "desc";
            limit?: string;
            afterSeq?: string;
            beforeSeq?: string;
            signal?: AbortSignal;
        }): Promise<readonly ThreadEvent[]>;
    };
}

export interface DraftNotes {
    /** Older turns were left out by the limits above or hidden by a context clear. */
    olderOmitted: boolean;
    /** Messages cut at MAX_ENTRY_CHARS. */
    truncatedCount: number;
    /** The fork is still answering; its running turn is not included. */
    runningExcluded: boolean;
}

export interface MergeTarget {
    id: string;
    title: string;
    archived: boolean;
}

type MergeDraft =
    | { kind: "not-fork" }
    | { kind: "target-missing" }
    | { kind: "ready"; target: MergeTarget; body: string; notes: DraftNotes };

/** BB's HTTP client error for a thread that does not exist or was deleted. */
export function isThreadNotFound(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "thread_not_found"
    );
}

function threadTitle(thread: ThreadLike): string {
    return thread.title ?? thread.titleFallback ?? thread.id;
}

function isArchivedOrDeleted(thread: ThreadLike): boolean {
    return thread.archivedAt !== null || thread.deletedAt !== null;
}

function flattenRows(rows: readonly TimelineRowLike[], into: Map<string, TimelineRowLike>): void {
    for (const row of rows) {
        into.set(row.id, row);
        if (row.children) flattenRows(row.children, into);
    }
}

async function readForkRows(
    threads: MergeThreadsApi,
    threadId: string,
    startSeq: number,
    signal: AbortSignal | undefined,
): Promise<{ rows: TimelineRowLike[]; capped: boolean; contextBoundarySeq: number | null }> {
    const byId = new Map<string, TimelineRowLike>();
    let page = await threads.timeline({ threadId, includeNestedRows: "true", signal });
    const contextBoundarySeq = page.contextBoundarySeq;
    flattenRows(page.rows, byId);
    for (let read = 1; ; read += 1) {
        const cursor = page.timelinePage.olderCursor;
        const olderEnd = page.timelinePage.olderRowsSourceSeqEnd;
        // Older rows that end at or before the fork start are inherited history.
        if (cursor === null || (olderEnd !== null && olderEnd <= startSeq)) {
            return { rows: [...byId.values()], capped: false, contextBoundarySeq };
        }
        if (read >= MAX_TIMELINE_PAGES) {
            return { rows: [...byId.values()], capped: true, contextBoundarySeq };
        }
        page = await threads.timeline({
            threadId,
            includeNestedRows: "true",
            beforeAnchorId: cursor.anchorId,
            beforeAnchorSeq: String(cursor.anchorSeq),
            signal,
        });
        flattenRows(page.rows, byId);
    }
}

/**
 * Returns the turn's last reply that BB recorded as a normal agent message.
 * Timeline rows with role "assistant" can also come from older system events,
 * so each candidate is checked against its closing item/completed event.
 */
async function lastNormalReply(
    threads: MergeThreadsApi,
    threadId: string,
    replies: TimelineRowLike[],
    signal: AbortSignal | undefined,
): Promise<TimelineRowLike | null> {
    const newestFirst = [...replies].sort((a, b) => b.sourceSeqEnd - a.sourceSeqEnd);
    for (const reply of newestFirst.slice(0, MAX_REPLY_CHECKS)) {
        const [event] = await threads.events.list({
            threadId,
            types: ["item/completed"],
            afterSeq: String(reply.sourceSeqEnd - 1),
            beforeSeq: String(reply.sourceSeqEnd + 1),
            limit: "1",
            signal,
        });
        if (event?.type === "item/completed" && event.data.item.type === "agentMessage") {
            return reply;
        }
    }
    return null;
}

function clip(text: string): { text: string; truncated: boolean } {
    const trimmed = text.trim();
    if (trimmed.length <= MAX_ENTRY_CHARS) return { text: trimmed, truncated: false };
    return { text: trimmed.slice(0, MAX_ENTRY_CHARS) + TRUNCATION_MARK, truncated: true };
}

/** Loads the destination and the fork's own completed exchanges as a draft. */
export async function loadMergeDraft(
    threads: MergeThreadsApi,
    forkThreadId: string,
    signal?: AbortSignal,
): Promise<MergeDraft> {
    const fork = await threads.get({ threadId: forkThreadId, signal });
    if (fork.originKind !== "fork" || fork.sourceThreadId === null) return { kind: "not-fork" };
    let targetThread: ThreadLike;
    try {
        targetThread = await threads.get({ threadId: fork.sourceThreadId, signal });
    } catch (error) {
        if (isThreadNotFound(error)) return { kind: "target-missing" };
        throw error;
    }
    const target = {
        id: targetThread.id,
        title: threadTitle(targetThread),
        archived: isArchivedOrDeleted(targetThread),
    };
    const notes: DraftNotes = {
        olderOmitted: false,
        truncatedCount: 0,
        runningExcluded: fork.status !== "idle" && fork.status !== "error",
    };

    // A standard fork copies the source history first and records its own
    // client/thread/start afterwards, so everything later belongs to the fork.
    const [start] = await threads.events.list({
        threadId: forkThreadId,
        types: ["client/thread/start"],
        order: "asc",
        limit: "1",
        signal,
    });
    // Without the start event inherited rows cannot be told apart, so the
    // person writes the text instead.
    if (start === undefined) {
        return { kind: "ready", target, body: "", notes };
    }

    const completedEvents = await threads.events.list({
        threadId: forkThreadId,
        types: ["turn/completed"],
        afterSeq: String(start.seq),
        order: "desc",
        limit: String(EVENTS_PAGE_LIMIT),
        signal,
    });
    const completedTurns: { turnId: string; seq: number }[] = [];
    for (const event of completedEvents) {
        if (
            event.type === "turn/completed" &&
            event.scope.kind === "turn" &&
            event.data.status === "completed"
        ) {
            completedTurns.push({ turnId: event.scope.turnId, seq: event.seq });
        }
    }
    const keptTurns = completedTurns.slice(0, MAX_TURNS);
    const keptTurnIds = new Set(keptTurns.map((turn) => turn.turnId));
    notes.olderOmitted =
        completedEvents.length >= EVENTS_PAGE_LIMIT || completedTurns.length > MAX_TURNS;

    const { rows, capped, contextBoundarySeq } = await readForkRows(
        threads,
        forkThreadId,
        start.seq,
        signal,
    );
    if (capped) notes.olderOmitted = true;

    const prompts: TimelineRowLike[] = [];
    const repliesByTurn = new Map<string, TimelineRowLike[]>();
    const seenTurnIds = new Set<string>();
    for (const row of rows) {
        if (row.kind !== "conversation" || row.sourceSeqStart <= start.seq) continue;
        if (row.turnId === null || !keptTurnIds.has(row.turnId)) continue;
        seenTurnIds.add(row.turnId);
        if (row.role === "user") {
            if (row.initiator === "user" && row.turnRequest?.status === "accepted") {
                prompts.push(row);
            }
        } else if (row.role === "assistant") {
            const replies = repliesByTurn.get(row.turnId) ?? [];
            replies.push(row);
            repliesByTurn.set(row.turnId, replies);
        }
    }
    // When BB hides history after a context clear, fork turns completed before
    // the clear have events but no rows; their text is not read from elsewhere.
    if (
        contextBoundarySeq !== null &&
        contextBoundarySeq > start.seq &&
        keptTurns.some((turn) => turn.seq < contextBoundarySeq && !seenTurnIds.has(turn.turnId))
    ) {
        notes.olderOmitted = true;
    }
    const replies = await Promise.all(
        [...repliesByTurn.values()].map((turnReplies) =>
            lastNormalReply(threads, forkThreadId, turnReplies, signal),
        ),
    );

    const entries = [...prompts, ...replies.filter((row) => row !== null)].sort(
        (a, b) => a.sourceSeqStart - b.sourceSeqStart,
    );
    const blocks: string[] = [];
    for (const row of entries) {
        const { text, truncated } = clip(row.text ?? "");
        if (text === "") continue;
        if (truncated) notes.truncatedCount += 1;
        blocks.push(`${row.role === "user" ? USER_LABEL : ASSISTANT_LABEL}\n${text}`);
    }
    const body = blocks.length === 0 ? "" : [DRAFT_HEADER, ...blocks].join("\n\n");
    return { kind: "ready", target, body, notes };
}

export type MergeFailure =
    | "empty"
    | "fork-unavailable"
    | "relation-changed"
    | "target-unavailable";

export class MergeError extends Error {
    readonly code: MergeFailure;

    constructor(code: MergeFailure) {
        super(code);
        this.name = "MergeError";
        this.code = code;
    }
}

async function getOrFail(
    threads: MergeThreadsApi,
    threadId: string,
    missing: MergeFailure,
): Promise<ThreadLike> {
    try {
        return await threads.get({ threadId });
    } catch (error) {
        if (isThreadNotFound(error)) throw new MergeError(missing);
        throw error;
    }
}

interface SentMerge {
    delivery: Delivery;
    forkThreadId: string;
    sharesEnvironment: boolean;
}

/**
 * Re-reads both threads, then sends the confirmed text to the fork's source
 * once. Nothing is sent when the text is empty, either thread is archived or
 * gone, or the fork no longer points at the expected destination.
 */
export async function sendMerge(
    threads: MergeThreadsApi,
    request: { forkThreadId: string; targetThreadId: string; text: string },
): Promise<SentMerge> {
    const text = request.text.trim();
    if (text === "") throw new MergeError("empty");

    const fork = await getOrFail(threads, request.forkThreadId, "fork-unavailable");
    if (isArchivedOrDeleted(fork)) throw new MergeError("fork-unavailable");
    if (fork.originKind !== "fork" || fork.sourceThreadId !== request.targetThreadId) {
        throw new MergeError("relation-changed");
    }
    const target = await getOrFail(threads, request.targetThreadId, "target-unavailable");
    if (isArchivedOrDeleted(target)) throw new MergeError("target-unavailable");

    const result = await threads.send({
        threadId: target.id,
        mode: "queue-if-active",
        input: [{ type: "text", text, mentions: [] }],
        senderThreadId: fork.id,
    });
    return {
        delivery: result.delivery,
        forkThreadId: fork.id,
        sharesEnvironment: fork.environmentId === target.environmentId,
    };
}

export async function archiveMergedFork(
    threads: MergeThreadsApi,
    { forkThreadId, sharesEnvironment }: SentMerge,
): Promise<"archived" | "different-environment" | "children" | "failed"> {
    // Archiving can retire an environment when its last live thread is removed.
    if (!sharesEnvironment) return "different-environment";

    const args = { threadId: forkThreadId };
    try {
        // The SDK archives the whole subtree, so preserve visible descendants.
        const summary = await threads.childSummary(args);
        if (summary.unarchivedDescendantCount > 0) return "children";
        await threads.archive(args);
        return "archived";
    } catch {
        return "failed";
    }
}
