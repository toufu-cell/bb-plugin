import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
    definePluginApp,
    experimental_useSidebarThreads,
    experimental_useTabVisible,
    useBbNavigate,
    useSdk,
    type ExperimentalThreadActionTabProps,
    type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import { createForkStore, type DraftSnapshot } from "./lib/fork-store";
import {
    archiveMergedFork,
    loadMergeDraft,
    MergeError,
    sendMerge,
    type DraftNotes,
    type MergeFailure,
    type MergeTarget,
    type MergeThreadsApi,
} from "./lib/merge";

type LoadState =
    | { kind: "loading" }
    | { kind: "error" }
    | { kind: "not-fork" }
    | { kind: "target-missing" }
    | { kind: "ready"; snapshot: DraftSnapshot };

const FAILURE_MESSAGES: Record<MergeFailure, string> = {
    empty: "取り込む内容を入力してください",
    "fork-unavailable": "この会話はアーカイブ済みか削除済みのため送れません",
    "relation-changed": "取り込み先が変わったため、タブを開き直してから送ってください",
    "target-unavailable": "元の会話はアーカイブ済みか削除済みのため送れません",
};
const RESTORE_HINT = "アーカイブ済みの場合は、元の会話の「…」メニューで「Unarchive」を選ぶと送れます";
const ARCHIVE_WARNINGS = {
    "different-environment": "元の会話と作業環境が異なるため、分岐した会話は一覧に残しました",
    children: "配下に未アーカイブの会話があるため、分岐した会話は一覧に残しました",
    failed: "送信後、分岐した会話をアーカイブできませんでした",
};

const forkStore = createForkStore();
/** Visible forms per fork when a send settles. */
const viewers = new Map<string, number>();

function useForkEntry(forkId: string) {
    return useSyncExternalStore(forkStore.subscribe, () => forkStore.get(forkId));
}

function errorMessage(error: unknown): string {
    if (error instanceof MergeError) return FAILURE_MESSAGES[error.code];
    const detail = error instanceof Error ? error.message : String(error);
    return `送れませんでした（${detail}）`;
}

function noteLines(
    notes: DraftNotes,
    { draftEmpty, restored, sending }: { draftEmpty: boolean; restored: boolean; sending: boolean },
): string[] {
    const lines: string[] = [];
    if (restored) {
        lines.push("編集中の内容を残しています");
        if (!sending) {
            lines.push("最新のやり取りから初期値を作り直すには、内容を空にしてタブを開き直してください");
        }
    } else if (draftEmpty) {
        lines.push("分岐後に完了したやり取りが見つからないため、内容を入力してください");
    }
    if (notes.runningExcluded) lines.push("初期値には応答中のやり取りを含めていません");
    if (notes.olderOmitted) lines.push("初期値には古いやり取りを含めていません");
    if (notes.truncatedCount > 0) lines.push("初期値では長い発言を途中までにしています");
    return lines;
}

/**
 * Shows the action on visible forks, and keeps it on a visible thread that
 * still has saved text after BB cleared its source link.
 */
function useIsFork({ threadId }: ExperimentalThreadTabProps): boolean {
    const { threads } = experimental_useSidebarThreads();
    const entry = useForkEntry(threadId);
    return threads.some(
        (thread) =>
            thread.id === threadId &&
            !thread.isHidden &&
            ((thread.originKind === "fork" && thread.sourceThreadId !== null) ||
                entry.saved !== null),
    );
}

/**
 * The sidebar lists active threads only, so archiving, restoring or renaming
 * the destination after the panel opened shows at once.
 */
function useLiveTarget(target: MergeTarget): { title: string; unavailable: boolean } {
    const { status, threads } = experimental_useSidebarThreads();
    const record = threads.find((thread) => thread.id === target.id);
    return {
        title: record?.displayTitle ?? target.title,
        unavailable: status === "ready" ? record === undefined : target.archived,
    };
}

function MergePanel({ threadId }: { threadId: string }) {
    // Saved text opens without reading the history again.
    const [saved] = useState(() => forkStore.get(threadId).saved);
    if (saved !== null) {
        return (
            <DraftForm
                forkThreadId={threadId}
                snapshot={saved.snapshot}
                initialText={saved.text}
                restored
            />
        );
    }
    return <FreshDraftPanel threadId={threadId} />;
}

function FreshDraftPanel({ threadId }: { threadId: string }) {
    const threads: MergeThreadsApi = useSdk().threads;
    const [load, setLoad] = useState<LoadState>({ kind: "loading" });
    const [retryKey, setRetryKey] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        setLoad({ kind: "loading" });
        loadMergeDraft(threads, threadId, controller.signal).then(
            (draft) => {
                if (controller.signal.aborted) return;
                if (draft.kind !== "ready") {
                    setLoad({ kind: draft.kind });
                    return;
                }
                forkStore.loaded(threadId);
                setLoad({
                    kind: "ready",
                    snapshot: { target: draft.target, notes: draft.notes, body: draft.body },
                });
            },
            () => {
                if (!controller.signal.aborted) setLoad({ kind: "error" });
            },
        );
        return () => controller.abort();
    }, [threads, threadId, retryKey]);

    if (load.kind === "loading") {
        return <p className="text-sm text-muted-foreground">読み込み中</p>;
    }
    if (load.kind === "not-fork") {
        return (
            <p className="text-sm text-muted-foreground">
                この会話は分岐した会話ではないため取り込めません
            </p>
        );
    }
    if (load.kind === "target-missing") {
        return (
            <p role="status" className="text-sm font-medium text-foreground">
                元の会話が見つからないため取り込めません
            </p>
        );
    }
    if (load.kind === "error") {
        return (
            <div className="flex flex-col items-start gap-2">
                <p role="alert" className="text-sm text-destructive">
                    会話を読み込めませんでした
                </p>
                <button
                    type="button"
                    onClick={() => setRetryKey((key) => key + 1)}
                    className={SECONDARY_BUTTON}
                >
                    読み込み直す
                </button>
            </div>
        );
    }
    return (
        <DraftForm
            forkThreadId={threadId}
            snapshot={load.snapshot}
            initialText={load.snapshot.body}
            restored={false}
        />
    );
}

function DraftForm({
    forkThreadId,
    snapshot,
    initialText,
    restored,
}: {
    forkThreadId: string;
    snapshot: DraftSnapshot;
    initialText: string;
    restored: boolean;
}) {
    const threads: MergeThreadsApi = useSdk().threads;
    const navigate = useBbNavigate();
    const tabVisible = experimental_useTabVisible();
    const textareaId = useId();
    const archiveHintId = useId();
    const entry = useForkEntry(forkThreadId);
    const [text, setText] = useState(initialText);
    const target = useLiveTarget(snapshot.target);

    useEffect(() => {
        if (!tabVisible) return;
        viewers.set(forkThreadId, (viewers.get(forkThreadId) ?? 0) + 1);
        return () => {
            viewers.set(forkThreadId, (viewers.get(forkThreadId) ?? 1) - 1);
        };
    }, [forkThreadId, tabVisible]);

    const changeText = (value: string) => {
        setText(value);
        forkStore.edit(forkThreadId, value, snapshot);
    };

    const send = async () => {
        const submitted = text;
        if (!forkStore.beginSend(forkThreadId, submitted, snapshot)) return;
        const sent = await sendMerge(threads, {
            forkThreadId,
            targetThreadId: snapshot.target.id,
            text: submitted,
        }).catch((error: unknown) => {
            const message = errorMessage(error);
            forkStore.finishSend(forkThreadId, submitted, message);
            if ((viewers.get(forkThreadId) ?? 0) === 0) toast.error(message);
            return null;
        });
        if (sent === null) return;

        try {
            toast.success(
                sent.delivery === "queued"
                    ? `「${target.title}」の待ち行列に追加しました`
                    : `「${target.title}」に送りました`,
            );
            if ((viewers.get(forkThreadId) ?? 0) > 0) navigate.toThread(snapshot.target.id);
            const archive = await archiveMergedFork(threads, sent);
            if (archive !== "archived") toast.warning(ARCHIVE_WARNINGS[archive]);
        } finally {
            forkStore.finishSend(forkThreadId, submitted, null);
        }
    };

    const sending = entry.sendingText !== null;
    const alreadySent = entry.sentText !== null && entry.sentText === text;
    const canSend = !sending && !alreadySent && !target.unavailable && text.trim() !== "";
    const lines = noteLines(snapshot.notes, { draftEmpty: snapshot.body === "", restored, sending });
    // The status above already says the destination cannot receive the text.
    const visibleError =
        target.unavailable && entry.error === FAILURE_MESSAGES["target-unavailable"]
            ? null
            : entry.error;

    return (
        <div className="flex h-full min-h-0 flex-col gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">取り込み先</span>
                <span className="break-words text-sm font-medium text-foreground">
                    {target.title}
                </span>
                {target.unavailable ? (
                    <div role="status" className="mt-1.5 flex flex-col gap-0.5 leading-[1.7]">
                        <span className="text-sm font-medium text-foreground">
                            {FAILURE_MESSAGES["target-unavailable"]}
                        </span>
                        <span className="text-xs text-muted-foreground">{RESTORE_HINT}</span>
                    </div>
                ) : null}
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                <label htmlFor={textareaId} className="text-xs text-muted-foreground">
                    取り込む内容
                </label>
                <textarea
                    id={textareaId}
                    value={text}
                    onChange={(event) => changeText(event.target.value)}
                    readOnly={sending}
                    aria-busy={sending}
                    className="min-h-40 w-full flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm leading-[1.75] text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring read-only:opacity-60"
                />
                {lines.length > 0 ? (
                    <ul className="flex flex-col gap-0.5 text-xs leading-[1.7] text-muted-foreground">
                        {lines.map((line) => (
                            <li key={line}>{line}</li>
                        ))}
                    </ul>
                ) : null}
            </div>
            {visibleError !== null ? (
                <p role="alert" className="text-sm leading-[1.7] text-destructive">
                    {visibleError}
                </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
                <button
                    type="button"
                    onClick={() => void send()}
                    disabled={!canSend}
                    aria-busy={sending}
                    aria-describedby={archiveHintId}
                    className={PRIMARY_BUTTON}
                >
                    {sending ? "送信中" : "元の会話に送る"}
                </button>
                {alreadySent ? (
                    <span className="text-xs text-muted-foreground">送信済み</span>
                ) : null}
                <p id={archiveHintId} className="basis-full text-xs leading-[1.7] text-muted-foreground">
                    送信後にこの会話が自動でアーカイブされると、応答中の処理も終了します
                </p>
            </div>
        </div>
    );
}

const BUTTON_BASE =
    "inline-flex h-8 items-center justify-center rounded-md px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const PRIMARY_BUTTON = `${BUTTON_BASE} bg-primary text-primary-foreground hover:bg-primary/90`;
const SECONDARY_BUTTON = `${BUTTON_BASE} border border-input bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground`;

function MergeTab({ threadId }: ExperimentalThreadActionTabProps) {
    // A new key per thread drops the previous thread's form state.
    return <MergePanel key={threadId} threadId={threadId} />;
}

export default definePluginApp((app) => {
    app.slots.experimental_tab({
        context: { kind: "thread" },
        availability: "action",
        id: "merge-into-source",
        title: "元の会話に取り込む",
        icon: "GitMerge",
        layout: "padded",
        useVisible: useIsFork,
        component: MergeTab,
    });
});
