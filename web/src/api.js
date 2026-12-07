// Thin client for the API. The API answers { ok, data } or { ok: false, error }.
const TOKEN = import.meta.env.VITE_API_TOKEN || "dev-token-dana";

async function call(method, url, body, signal) {
    const res = await fetch(url, {
        method,
        headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal
    });
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || "servererror");
    return json.data;
}

export const api = {
    me: (signal) => call("GET", "/api/me", undefined, signal),
    studies: ({ q = "", page = 1, limit = 25, signal } = {}) => {
        const qs = new URLSearchParams();
        qs.set("page", String(page));
        qs.set("limit", String(limit));
        if (q && q.trim()) qs.set("q", q.trim());
        return call("GET", "/api/studies?" + qs.toString(), undefined, signal);
    },
    responses: (studyId, { status, page = 1, limit = 500, signal } = {}) => {
        const qs = new URLSearchParams();
        if (status && status !== "all") qs.set("status", status);
        qs.set("page", String(page));
        qs.set("limit", String(limit));
        return call("GET", "/api/studies/" + studyId + "/responses?" + qs.toString(), undefined, signal);
    },
    rejectResponse: (studyId, responseId, reason) =>
        call("POST", "/api/studies/" + studyId + "/responses/" + responseId + "/reject", { reason })
};
