import React, { useEffect, useRef, useState } from "react";

function friendlyRejectError(code) {
    if (code === "alreadyrejected") return "This response was already rejected. The study has been refreshed.";
    if (code === "notcompleted") return "Only completed responses can be rejected.";
    if (code === "invalidreason") return "Reason must be between 1 and 500 characters.";
    return "Could not reject this response. Nothing was changed. Please try again.";
}

export default function RejectDialog({ target, onCancel, onSubmit }) {
    const [reason, setReason] = useState("");
    const [error, setError] = useState("");
    const [submitting, setSubmitting] = useState(false);

    const submittingRef = useRef(false);
    const textareaRef = useRef(null);
    const dialogRef = useRef(null);

    useEffect(() => {
        if (textareaRef.current) {
            textareaRef.current.focus();
        }
    }, []);

    useEffect(() => {
        function onKeyDown(e) {
            if (e.key === "Escape") {
                if (!submittingRef.current) {
                    e.preventDefault();
                    onCancel();
                }
                return;
            }
            if (e.key === "Tab" && dialogRef.current) {
                const focusable = dialogRef.current.querySelectorAll(
                    "textarea, button:not([disabled]), [tabindex]:not([tabindex='-1'])"
                );
                if (!focusable.length) return;
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        }
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [onCancel]);

    async function handleSubmit(e) {
        e.preventDefault();
        if (submittingRef.current) return;

        const trimmed = reason.trim();
        if (trimmed.length < 1 || trimmed.length > 500) {
            setError("Reason must be between 1 and 500 characters.");
            if (textareaRef.current) textareaRef.current.focus();
            return;
        }

        submittingRef.current = true;
        setSubmitting(true);
        setError("");
        try {
            await onSubmit(target._id, trimmed);
        } catch (err) {
            setError(friendlyRejectError(err && err.message));
            submittingRef.current = false;
            setSubmitting(false);
            if (textareaRef.current) textareaRef.current.focus();
        }
    }

    const trimmedLen = reason.trim().length;
    const payoutDollars = ((target.payoutCents || 0) / 100).toFixed(2);

    return (
        <div
            className="dialog-backdrop"
            onMouseDown={(e) => {
                if (e.target === e.currentTarget && !submittingRef.current) onCancel();
            }}
        >
            <div
                ref={dialogRef}
                className="dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="reject-dialog-title"
            >
                <h3 id="reject-dialog-title">Reject response</h3>
                <p>
                    {target.participantName}'s payout of ${payoutDollars} is taken back, your charge is refunded and the
                    slot is freed.
                </p>
                {error && (
                    <div className="alert" role="alert">
                        {error}
                    </div>
                )}
                <form onSubmit={handleSubmit}>
                    <label htmlFor="reject-reason">Reason</label>
                    <textarea
                        ref={textareaRef}
                        id="reject-reason"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        onKeyDown={(e) => {
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                handleSubmit(e);
                            }
                        }}
                        disabled={submitting}
                    />
                    <div className="meta">
                        <span>The participant does not see this.</span>
                        <span>{trimmedLen} / 500</span>
                    </div>
                    <div className="actions">
                        <button type="button" className="plain" onClick={onCancel} disabled={submitting}>
                            Cancel
                        </button>
                        <button type="submit" className="primary" disabled={submitting}>
                            {submitting ? "Rejecting…" : "Reject response"}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
