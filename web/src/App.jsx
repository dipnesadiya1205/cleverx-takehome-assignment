import React, { useEffect, useState } from "react";
import { api } from "./api.js";
import StudyList from "./StudyList.jsx";
import ResponseTable from "./ResponseTable.jsx";

const PAGE_SIZE = 25;

export default function App() {
    const [me, setMe] = useState(null);
    const [listData, setListData] = useState(null);
    const [loadingList, setLoadingList] = useState(true);
    const [searchInput, setSearchInput] = useState("");
    const [debouncedQuery, setDebouncedQuery] = useState("");
    const [page, setPage] = useState(1);
    const [selectedStudy, setSelectedStudy] = useState(null);
    const [error, setError] = useState("");

    useEffect(() => {
        const t = setTimeout(() => {
            setDebouncedQuery(searchInput);
        }, 200);
        return () => clearTimeout(t);
    }, [searchInput]);

    useEffect(() => {
        const ac = new AbortController();
        api.me(ac.signal).then(setMe).catch((e) => {
            if (e.name !== "AbortError") setError(e.message);
        });
        return () => ac.abort();
    }, []);

    useEffect(() => {
        let cancelled = false;
        let activeController = null;

        function fetchStudies(showLoading) {
            if (activeController) activeController.abort();
            const ac = new AbortController();
            activeController = ac;
            if (showLoading) setLoadingList(true);
            api.studies({ q: debouncedQuery, page, limit: PAGE_SIZE, signal: ac.signal })
                .then((data) => {
                    if (cancelled) return;
                    setListData(data);
                    setLoadingList(false);
                    setError("");
                    setSelectedStudy((prev) => {
                        if (!prev) return null;
                        const match = data.studies.find((s) => s._id === prev._id);
                        return match || prev;
                    });
                })
                .catch((e) => {
                    if (cancelled || e.name === "AbortError") return;
                    setLoadingList(false);
                    setError(e.message);
                });
        }

        fetchStudies(true);
        const timer = setInterval(() => {
            if (!document.hidden) fetchStudies(false);
        }, 30000);
        function onVisibilityChange() {
            if (!document.hidden) fetchStudies(false);
        }
        document.addEventListener("visibilitychange", onVisibilityChange);
        return () => {
            cancelled = true;
            if (activeController) activeController.abort();
            clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [debouncedQuery, page]);

    function handleSearchChange(val) {
        setSearchInput(val);
        setPage(1);
    }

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
            {error && <p className="error">Something went wrong: {error}</p>}
            <main>
                <StudyList
                    studies={listData ? listData.studies : null}
                    total={listData ? listData.total : 0}
                    page={listData ? listData.page : page}
                    totalPages={listData ? listData.totalPages : 1}
                    search={searchInput}
                    onSearchChange={handleSearchChange}
                    onPageChange={setPage}
                    selectedId={selectedStudy ? selectedStudy._id : null}
                    onSelect={setSelectedStudy}
                    loading={loadingList}
                />
                <section className="detail">
                    {selectedStudy ? (
                        <ResponseTable key={selectedStudy._id} study={selectedStudy} />
                    ) : (
                        <p className="muted">Pick a study to see its responses.</p>
                    )}
                </section>
            </main>
        </div>
    );
}
