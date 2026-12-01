// Per-fork state shared by every mount of the merge tab. BB unmounts a panel
// tab when another tab is selected, so edits, an in-flight send and its result
// live here instead of in component state. Memory only: a page reload clears it.
import type { DraftNotes, MergeTarget } from "./merge";

/** What the panel showed when the draft was built, kept with edited text. */
export interface DraftSnapshot {
    target: MergeTarget;
    notes: DraftNotes;
    /** The generated draft the edits started from. */
    body: string;
}

export interface ForkEntry {
    /** Edited text, or the text being sent; null means build a fresh draft. */
    saved: { text: string; snapshot: DraftSnapshot } | null;
    /** Text of the send in flight. */
    sendingText: string | null;
    /** Text delivered by the last successful send, retained until the next edit or page reload. */
    sentText: string | null;
    error: string | null;
}

const EMPTY: ForkEntry = { saved: null, sendingText: null, sentText: null, error: null };

export function createForkStore() {
    const entries = new Map<string, ForkEntry>();
    const listeners = new Set<() => void>();

    function get(forkId: string): ForkEntry {
        return entries.get(forkId) ?? EMPTY;
    }

    function update(forkId: string, patch: Partial<ForkEntry>): void {
        entries.set(forkId, { ...get(forkId), ...patch });
        for (const listener of listeners) listener();
    }

    return {
        get,

        subscribe(listener: () => void): () => void {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },

        /** Clears the previous error after a fresh draft is built. */
        loaded(forkId: string): void {
            update(forkId, { error: null });
        },

        /** Keeps edited text. Unedited or emptied text lets the next open rebuild the draft. */
        edit(forkId: string, text: string, snapshot: DraftSnapshot): void {
            const unedited = text === snapshot.body || text.trim() === "";
            update(forkId, {
                saved: unedited ? null : { text, snapshot },
                sentText: null,
                error: null,
            });
        },

        /** Returns false while another send for this fork is in flight. */
        beginSend(forkId: string, text: string, snapshot: DraftSnapshot): boolean {
            if (get(forkId).sendingText !== null) return false;
            update(forkId, { saved: { text, snapshot }, sendingText: text, error: null });
            return true;
        },

        finishSend(forkId: string, text: string, error: string | null): void {
            if (error !== null) {
                update(forkId, { sendingText: null, error });
                return;
            }
            const { saved } = get(forkId);
            update(forkId, {
                // Only the text that was sent is dropped; newer saved text stays.
                saved: saved !== null && saved.text === text ? null : saved,
                sendingText: null,
                sentText: text,
            });
        },
    };
}

export type ForkStore = ReturnType<typeof createForkStore>;
