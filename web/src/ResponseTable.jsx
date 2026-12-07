import React, { useEffect, useState } from "react";
import { api } from "./api.js";

function when(value) {
    return value ? new Date(value).toLocaleString() : "—";
}

export default function ResponseTable({ study }) {
    const [data, setData] = useState(null);
    const [error, setError] = useState("");

    useEffect(() => {
        let cancelled = false;
        let activeController = null;

        function load() {
            if (activeController) activeController.abort();
            const ac = new AbortController();
            activeController = ac;
            api.responses(study._id, ac.signal)
                .then((res) => {
                    if (cancelled || ac.signal.aborted) return;
                    setData(res);
                    setError("");
                })
                .catch((e) => {
                    if (cancelled || e.name === "AbortError") return;
                    setError(e.message);
                });
        }

        function onVisibilityChange() {
            if (!document.hidden) load();
        }

        setData(null);
        setError("");
        load();

        // Researchers leave a study open while it fills: keep the table fresh while visible.
        const timer = setInterval(() => {
            if (!document.hidden) load();
        }, 15000);
        document.addEventListener("visibilitychange", onVisibilityChange);

        return () => {
            cancelled = true;
            if (activeController) activeController.abort();
            clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [study._id]);

    if (error) return <p className="error">Could not load responses: {error}</p>;
    if (!data || data.study._id !== study._id) return <p className="muted">Loading responses…</p>;

    return (
        <div>
            <h2>{data.study.title}</h2>
            <table>
                <thead>
                    <tr>
                        <th>Participant</th>
                        <th>Country</th>
                        <th>Status</th>
                        <th>Completed</th>
                        <th>Payout</th>
                    </tr>
                </thead>
                <tbody>
                    {data.responses.map((r) => (
                        <tr key={r._id}>
                            <td>{r.participant.name}</td>
                            <td>{r.participant.country}</td>
                            <td>{r.status}</td>
                            <td>{when(r.completedAt)}</td>
                            <td>{r.payoutCents ? "$" + (r.payoutCents / 100).toFixed(2) : "—"}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
