import React from "react";

export default function StudyList({
    studies,
    total,
    page,
    totalPages,
    search,
    onSearchChange,
    onPageChange,
    selectedId,
    onSelect,
    loading
}) {
    return (
        <aside className="list">
            <input
                className="search"
                type="search"
                aria-label="Search studies"
                placeholder="Search studies"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
            />
            {!studies && loading ? (
                <p className="muted">Loading studies…</p>
            ) : studies && studies.length === 0 ? (
                <p className="muted">No matching studies.</p>
            ) : (
                studies &&
                studies.map((s) => (
                    <button
                        key={s._id}
                        type="button"
                        className={"row" + (s._id === selectedId ? " selected" : "")}
                        onClick={() => onSelect(s)}
                    >
                        <span className="title">{s.title}</span>
                        <span className={"badge " + s.status}>{s.status}</span>
                        <span className="numbers">
                            {s.completes} of {s.quota} completes · ${(s.spendCents / 100).toFixed(2)} spent
                        </span>
                    </button>
                ))
            )}
            {studies && (
                <div className="pager">
                    <button type="button" className="small" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
                        Previous
                    </button>
                    <span>
                        Page {page} of {totalPages} · {total} {total === 1 ? "study" : "studies"}
                    </span>
                    <button
                        type="button"
                        className="small"
                        disabled={page >= totalPages}
                        onClick={() => onPageChange(page + 1)}
                    >
                        Next
                    </button>
                </div>
            )}
        </aside>
    );
}
