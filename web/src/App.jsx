import React, { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import StudyList from "./StudyList.jsx";
import ResponseTable from "./ResponseTable.jsx";

const PAGE_SIZE = 25;
const VALID_FILTERS = ["all", "completed", "started", "invited", "rejected", "screened_out"];

function readUrlState() {
    const qs = new URLSearchParams(window.location.search);
    const study = qs.get("study") || null;
    const rawStatus = qs.get("status") || "all";
    const status = VALID_FILTERS.indexOf(rawStatus) !== -1 ? rawStatus : "all";
    return { study, status };
}

function writeUrlState(studyId, status) {
    const qs = new URLSearchParams();
    if (studyId) qs.set("study", studyId);
    if (studyId && status && status !== "all") qs.set("status", status);
    const next = qs.toString() ? "?" + qs.toString() : window.location.pathname;
    window.history.pushState(null, "", next);
}

export default function App() {
    const initial = readUrlState();
    const [me, setMe] = useState(null);
    const [listData, setListData] = useState(null);
    const [loadingList, setLoadingList] = useState(true);
    const [searchInput, setSearchInput] = useState("");
    const [debouncedQuery, setDebouncedQuery] = useState("");
    const [page, setPage] = useState(1);
    const [selectedId, setSelectedId] = useState(initial.study);
    const [selectedStudyHint, setSelectedStudyHint] = useState(null);
    const [statusFilter, setStatusFilter] = useState(initial.status);
    const [error, setError] = useState("");

    const listControllerRef = useRef(null);
    const listEpochRef = useRef(0);

    useEffect(() => {
        function onPopState() {
            const next = readUrlState();
            setSelectedId(next.study);
            setStatusFilter(next.status);
        }
        window.addEventListener("popstate", onPopState);
        return () => window.removeEventListener("popstate", onPopState);
    }, []);

    useEffect(() => {
        const t = setTimeout(() => {
            setDebouncedQuery(searchInput);
        }, 200);
        return () => clearTimeout(t);
    }, [searchInput]);

    const loadMe = useCallback(() => {
        return api.me().then(setMe).catch((e) => setError(e.message));
    }, []);

    useEffect(() => {
        loadMe();
    }, [loadMe]);

    const fetchStudies = useCallback(
        (showLoading) => {
            if (listControllerRef.current) listControllerRef.current.abort();
            const ac = new AbortController();
            listControllerRef.current = ac;
            const requestEpoch = listEpochRef.current;

            if (showLoading) setLoadingList(true);
            return api
                .studies({ q: debouncedQuery, page, limit: PAGE_SIZE, signal: ac.signal })
                .then((data) => {
                    if (ac.signal.aborted || requestEpoch !== listEpochRef.current) return;
                    setListData(data);
                    setLoadingList(false);
                    setError("");
                })
                .catch((e) => {
                    if (e.name === "AbortError" || requestEpoch !== listEpochRef.current) return;
                    setLoadingList(false);
                    setError(e.message || "loaderror");
                });
        },
        [debouncedQuery, page]
    );

    useEffect(() => {
        listEpochRef.current += 1;
        fetchStudies(true);
        const timer = setInterval(() => {
            if (!document.hidden) fetchStudies(false);
        }, 30000);
        function onVisibilityChange() {
            if (!document.hidden) fetchStudies(false);
        }
        document.addEventListener("visibilitychange", onVisibilityChange);
        return () => {
            listEpochRef.current += 1;
            if (listControllerRef.current) listControllerRef.current.abort();
            clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [fetchStudies]);

    const handleAfterMutation = useCallback(() => {
        listEpochRef.current += 1;
        loadMe();
        fetchStudies(false);
    }, [loadMe, fetchStudies]);

    function handleSearchChange(val) {
        setSearchInput(val);
        setPage(1);
    }

    function handleSelectStudy(study) {
        if (study._id === selectedId) return;
        setSelectedStudyHint(study);
        setSelectedId(study._id);
        setStatusFilter("all");
        writeUrlState(study._id, "all");
    }

    function handleStatusChange(nextStatus) {
        if (nextStatus === statusFilter) return;
        setStatusFilter(nextStatus);
        writeUrlState(selectedId, nextStatus);
    }

    const activeStudyHint =
        (listData && listData.studies.find((s) => s._id === selectedId)) ||
        (selectedStudyHint && selectedStudyHint._id === selectedId ? selectedStudyHint : null);

    return (
        <div className="app">
            <header>
                <h1>Studies</h1>
                {me && (
                    <span className="who">
                        {me.name} · {me.company} · balance ${(me.balanceCents / 100).toFixed(2)}
                    </span>
                )}
            </header>
            {error && (
                <div className="alert" role="alert">
                    Something went wrong: {error}{" "}
                    <button type="button" className="plain" onClick={() => { loadMe(); fetchStudies(true); }}>
                        Try again
                    </button>
                </div>
            )}
            <main>
                <StudyList
                    studies={listData ? listData.studies : null}
                    total={listData ? listData.total : 0}
                    page={listData ? listData.page : page}
                    totalPages={listData ? listData.totalPages : 1}
                    search={searchInput}
                    onSearchChange={handleSearchChange}
                    onPageChange={setPage}
                    selectedId={selectedId}
                    onSelect={handleSelectStudy}
                    loading={loadingList}
                />
                <section className="detail">
                    {selectedId ? (
                        <ResponseTable
                            key={selectedId}
                            studyId={selectedId}
                            initialStudy={activeStudyHint}
                            statusFilter={statusFilter}
                            onStatusChange={handleStatusChange}
                            onAfterMutation={handleAfterMutation}
                        />
                    ) : (
                        <p className="muted">Pick a study to see its responses.</p>
                    )}
                </section>
            </main>
        </div>
    );
}
