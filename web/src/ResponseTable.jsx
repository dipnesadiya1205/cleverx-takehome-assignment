import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import RejectDialog from "./RejectDialog.jsx";

const TABS = [
    { key: "all", label: "All", emptyText: "No responses yet." },
    { key: "completed", label: "Completed", emptyText: "No completed responses." },
    { key: "started", label: "Started", emptyText: "No started responses." },
    { key: "invited", label: "Invited", emptyText: "No invited responses." },
    { key: "rejected", label: "Rejected", emptyText: "No rejected responses." },
    { key: "screened_out", label: "Screened out", emptyText: "No screened out responses." }
];

const RESPONSE_PAGE_LIMIT = 500;

function formatWhen(value) {
    if (!value) return "—";
    return new Date(value).toLocaleString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function formatUpdatedAgo(ts, now) {
    if (!ts) return "";
    const secs = Math.max(0, Math.floor((now - ts) / 1000));
    if (secs < 5) return "Updated just now";
    if (secs < 60) return "Updated " + secs + " seconds ago";
    const mins = Math.floor(secs / 60);
    return "Updated " + mins + (mins === 1 ? " minute ago" : " minutes ago");
}

function tabCount(counts, key) {
    if (!counts) return 0;
    return key === "all" ? counts.total : counts[key] || 0;
}

export default function ResponseTable({ studyId, initialStudy, statusFilter, onStatusChange, onAfterMutation }) {
    const filterKey = studyId + ":" + statusFilter;
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
    const [lastUpdatedAt, setLastUpdatedAt] = useState(null);
    const [now, setNow] = useState(() => Date.now());
    const [rejectTarget, setRejectTarget] = useState(null);

    const responsePage = pageState.key === filterKey ? pageState.page : 1;
    const activeControllerRef = useRef(null);
    const epochRef = useRef(0);
    const lastTriggerRef = useRef(null);

    function setResponsePage(nextPage) {
        setPageState({ key: filterKey, page: nextPage });
    }

    const load = useCallback(
        (showLoading) => {
            if (activeControllerRef.current) activeControllerRef.current.abort();
            const ac = new AbortController();
            activeControllerRef.current = ac;
            const requestEpoch = epochRef.current;

            if (showLoading) setLoading(true);
            return api
                .responses(studyId, {
                    status: statusFilter,
                    page: responsePage,
                    limit: RESPONSE_PAGE_LIMIT,
                    signal: ac.signal
                })
                .then((res) => {
                    if (ac.signal.aborted || requestEpoch !== epochRef.current) return;
                    setData(res);
                    setLoading(false);
                    setError("");
                    const ts = Date.now();
                    setLastUpdatedAt(ts);
                    setNow(ts);
                })
                .catch((e) => {
                    if (e.name === "AbortError" || requestEpoch !== epochRef.current) return;
                    setLoading(false);
                    setError(e.message || "loaderror");
                });
        },
        [studyId, statusFilter, responsePage]
    );

    useEffect(() => {
        epochRef.current += 1;
        setError("");
        load(true);

        const timer = setInterval(() => {
            if (!document.hidden) load(false);
        }, 15000);

        function onVisibilityChange() {
            if (!document.hidden) load(false);
        }
        document.addEventListener("visibilitychange", onVisibilityChange);

        return () => {
            epochRef.current += 1;
            if (activeControllerRef.current) activeControllerRef.current.abort();
            clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [load]);

    useEffect(() => {
        if (!lastUpdatedAt) return;
        const ticker = setInterval(() => {
            if (!document.hidden) setNow(Date.now());
        }, 1000);
        return () => clearInterval(ticker);
    }, [lastUpdatedAt]);

    async function handleRejectSubmit(responseId, reason) {
        if (activeControllerRef.current) activeControllerRef.current.abort();
        epochRef.current += 1;
        try {
            await api.rejectResponse(studyId, responseId, reason);
        } catch (err) {
            if (err && err.message === "alreadyrejected") {
                load(false);
                if (onAfterMutation) onAfterMutation();
            }
            throw err;
        }
        setRejectTarget(null);
        await load(false);
        if (onAfterMutation) onAfterMutation();
    }

    function handleDialogCancel() {
        setRejectTarget(null);
        if (lastTriggerRef.current && typeof lastTriggerRef.current.focus === "function") {
            lastTriggerRef.current.focus();
        }
    }

    const studyInfo = data && data.study._id === studyId ? data.study : initialStudy;

    if (error && (!data || data.study._id !== studyId)) {
        return (
            <div className="state">
                <div className="alert" role="alert" style={{ display: "inline-block" }}>
                    Could not load this study.
                </div>
                <div>
                    <button type="button" className="plain" onClick={() => load(true)}>
                        Try again
                    </button>
                </div>
            </div>
        );
    }

    if (!data || data.study._id !== studyId) {
        return <div className="state">Loading responses…</div>;
    }

    const counts = data.counts || { total: 0, invited: 0, started: 0, completed: 0, rejected: 0, screened_out: 0 };
    const completes = counts.completed;
    const quota = studyInfo ? studyInfo.quota : data.study.quota;
    const isOverQuota = completes > quota;
    const fillPct = quota > 0 ? Math.min(100, Math.round((completes / quota) * 100)) : 0;
    const activeTabMeta = TABS.find((t) => t.key === statusFilter) || TABS[0];
    const pagination = data.pagination || { page: 1, limit: RESPONSE_PAGE_LIMIT, total: data.responses.length, totalPages: 1 };

    function handleTabKeyDown(e, index) {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        e.preventDefault();
        const nextIdx = e.key === "ArrowRight" ? (index + 1) % TABS.length : (index - 1 + TABS.length) % TABS.length;
        onStatusChange(TABS[nextIdx].key);
        const tabButtons = e.currentTarget.parentElement && e.currentTarget.parentElement.querySelectorAll('[role="tab"]');
        if (tabButtons && tabButtons[nextIdx]) tabButtons[nextIdx].focus();
    }

    return (
        <div>
            <div className="detail-head">
                <h2>{data.study.title}</h2>
                <span className={"badge " + data.study.status}>{data.study.status}</span>
                {lastUpdatedAt && <span className="updated">{formatUpdatedAgo(lastUpdatedAt, now)}</span>}
            </div>

            {error && (
                <div className="alert" role="alert">
                    Could not refresh responses.{" "}
                    <button type="button" className="plain" onClick={() => load(false)}>
                        Try again
                    </button>
                </div>
            )}

            <div className="quota">
                <div
                    className={"bar" + (isOverQuota ? " over" : "")}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={quota}
                    aria-valuenow={completes}
                >
                    <span style={{ width: fillPct + "%" }} />
                </div>
                <strong>
                    {completes} of {quota} completes
                </strong>
                {isOverQuota && <span className="over-text">{completes - quota} over quota</span>}
            </div>

            <div className="counts">
                <span>
                    <b>{counts.total}</b>invited in total
                </span>
                <span>
                    <b>{counts.invited}</b>invited, not started
                </span>
                <span>
                    <b>{counts.started}</b>started
                </span>
                <span>
                    <b>{counts.completed}</b>completed
                </span>
                <span>
                    <b>{counts.rejected}</b>rejected
                </span>
                <span>
                    <b>{counts.screened_out}</b>screened out
                </span>
            </div>

            <div className="tabs" role="tablist" aria-label="Filter responses by status">
                {TABS.map((t, idx) => (
                    <button
                        key={t.key}
                        type="button"
                        role="tab"
                        aria-selected={statusFilter === t.key}
                        className="tab"
                        onClick={() => onStatusChange(t.key)}
                        onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    >
                        {t.label} <span className="n">{tabCount(counts, t.key)}</span>
                    </button>
                ))}
            </div>

            {loading ? (
                <div className="state">Loading responses…</div>
            ) : data.responses.length === 0 ? (
                <div className="state">{activeTabMeta.emptyText}</div>
            ) : (
                <>
                    <table>
                        <thead>
                            <tr>
                                <th>Participant</th>
                                <th>Country</th>
                                <th>Status</th>
                                <th>Completed</th>
                                <th>Payout</th>
                                <th></th>
                            </tr>
                        </thead>
                        <tbody>
                            {data.responses.map((r) => (
                                <tr key={r._id}>
                                    <td>{r.participant.name}</td>
                                    <td>{r.participant.country}</td>
                                    <td className={r.status === "rejected" ? "status-rejected" : ""}>
                                        {r.status === "screened_out" ? "screened out" : r.status}
                                        {r.status === "rejected" && (
                                            <span className="reason">
                                                {r.rejectionReason}
                                                {r.rejectedAt ? " · rejected " + formatWhen(r.rejectedAt) : ""}
                                            </span>
                                        )}
                                    </td>
                                    <td>{formatWhen(r.completedAt)}</td>
                                    <td>{r.status === "completed" && r.payoutCents ? "$" + (r.payoutCents / 100).toFixed(2) : "—"}</td>
                                    <td>
                                        {r.status === "completed" && (
                                            <button
                                                type="button"
                                                className="small"
                                                onClick={(e) => {
                                                    lastTriggerRef.current = e.currentTarget;
                                                    setRejectTarget({
                                                        _id: r._id,
                                                        participantName: r.participant.name || "Participant",
                                                        payoutCents: r.payoutCents
                                                    });
                                                }}
                                            >
                                                Reject
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>

                    {pagination.totalPages > 1 && (
                        <div className="pager">
                            <button
                                type="button"
                                className="small"
                                disabled={pagination.page <= 1}
                                onClick={() => setResponsePage(pagination.page - 1)}
                            >
                                Previous
                            </button>
                            <span>
                                Page {pagination.page} of {pagination.totalPages} · {pagination.total} responses
                            </span>
                            <button
                                type="button"
                                className="small"
                                disabled={pagination.page >= pagination.totalPages}
                                onClick={() => setResponsePage(pagination.page + 1)}
                            >
                                Next
                            </button>
                        </div>
                    )}
                </>
            )}

            {rejectTarget && (
                <RejectDialog
                    key={rejectTarget._id}
                    target={rejectTarget}
                    onCancel={handleDialogCancel}
                    onSubmit={handleRejectSubmit}
                />
            )}
        </div>
    );
}
