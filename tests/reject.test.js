"use strict";

var h = require("./helpers");

var app;
beforeAll(async function () { app = await h.start(); });
afterAll(h.stop);
beforeEach(h.reset);

async function ledgerSumFor(filter) {
    var entries = await h.models.LedgerEntry.find(filter);
    return entries.reduce(function (sum, e) { return sum + e.amountCents; }, 0);
}

describe("reject completed response", function () {
    test("rejects a completed response, reverses money with ledger entries, and excludes from completes", async function () {
        var initialBalance = 100000;
        var owner = await h.makeResearcher({ balanceCents: initialBalance });
        await h.models.LedgerEntry.create({ researcher: owner._id, kind: "topup", amountCents: initialBalance, note: "Initial topup" });

        var study = await h.makeLiveStudy(owner, { quota: 5, incentiveCents: 1000 });
        var p = await h.makeParticipant({ name: "Ravi Haddad" });
        var resp = await h.invite(study, p);
        await h.complete(app, study, p);

        var res = await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + resp._id + "/reject", {
            reason: "  Gave the same answer to every question  "
        });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.data.response).toMatchObject({
            _id: String(resp._id),
            status: "rejected",
            rejectionReason: "Gave the same answer to every question"
        });
        expect(res.body.data.response.rejectedAt).toBeTruthy();

        var afterP = await h.models.Participant.findById(p._id);
        var afterR = await h.models.Researcher.findById(owner._id);
        var afterS = await h.models.Study.findById(study._id);

        expect(afterP.walletCents).toBe(0);
        expect(afterR.balanceCents).toBe(initialBalance);
        expect(afterS.completedCount).toBe(0);

        // Money rules in docs/DATA.md hold
        expect(afterP.walletCents).toBe(await ledgerSumFor({ participant: p._id }));
        expect(afterR.balanceCents).toBe(await ledgerSumFor({ researcher: owner._id }));

        var entries = await h.models.LedgerEntry.find({ response: resp._id }).sort({ kind: 1 });
        expect(entries.map(function (e) { return [e.kind, e.amountCents]; })).toEqual([
            ["charge", -1120],
            ["charge_refund", 1120],
            ["payout", 1000],
            ["payout_reversal", -1000]
        ]);

        // Excluded from stats, list, and responses filter
        var stats = (await h.as(app, owner).get("/api/studies/" + study._id + "/stats")).body.data;
        expect(stats.completedCount).toBe(0);
        expect(stats.completed).toBe(0);
        expect(stats.rejected).toBe(1);

        var list = (await h.as(app, owner).get("/api/studies")).body.data;
        expect(list[0].completes).toBe(0);
        expect(list[0].spendCents).toBe(0);

        var rejectedList = (await h.as(app, owner).get("/api/studies/" + study._id + "/responses?status=rejected")).body.data;
        expect(rejectedList.responses).toHaveLength(1);
        expect(rejectedList.responses[0].rejectionReason).toBe("Gave the same answer to every question");
    });

    test("validates ownership, status, and reason length (1..500)", async function () {
        var owner = await h.makeResearcher();
        var other = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner);
        var otherStudy = await h.makeLiveStudy(owner);
        var pInvited = await h.makeParticipant();
        var pCompleted = await h.makeParticipant();
        var rInvited = await h.invite(study, pInvited, "invited");
        var rCompleted = await h.invite(study, pCompleted);
        await h.complete(app, study, pCompleted);

        // Tenant isolation and response/study mismatch
        expect((await h.as(app, other).post("/api/studies/" + study._id + "/responses/" + rCompleted._id + "/reject", { reason: "bad" })).status).toBe(404);
        expect((await h.as(app, owner).post("/api/studies/" + otherStudy._id + "/responses/" + rCompleted._id + "/reject", { reason: "bad" })).status).toBe(404);
        expect((await h.as(app, owner).post("/api/studies/" + study._id + "/responses/not-an-id/reject", { reason: "bad" })).status).toBe(404);

        // Reason validation
        expect((await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + rCompleted._id + "/reject", {})).body.error).toBe("invalidreason");
        expect((await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + rCompleted._id + "/reject", { reason: "   " })).body.error).toBe("invalidreason");
        expect((await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + rCompleted._id + "/reject", { reason: "a".repeat(501) })).body.error).toBe("invalidreason");

        // Non-completed response
        expect((await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + rInvited._id + "/reject", { reason: "bad" })).body.error).toBe("notcompleted");

        // Exact 500-char reason succeeds
        var maxReason = "x".repeat(500);
        var okRes = await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + rCompleted._id + "/reject", { reason: maxReason });
        expect(okRes.body.ok).toBe(true);
        expect(okRes.body.data.response.rejectionReason).toBe(maxReason);
    });

    test("reopens a quota-closed study and frees the slot for another participant", async function () {
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner, { quota: 2, incentiveCents: 500 });
        var p1 = await h.makeParticipant();
        var p2 = await h.makeParticipant();
        var p3 = await h.makeParticipant();
        var r1 = await h.invite(study, p1);
        await h.invite(study, p2);
        await h.invite(study, p3);

        await h.complete(app, study, p1);
        await h.complete(app, study, p2);
        expect((await h.models.Study.findById(study._id)).status).toBe("closed");

        // Reject p1 -> study reopens to live with completedCount 1
        var rej = await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + r1._id + "/reject", { reason: "Speeding" });
        expect(rej.body.ok).toBe(true);

        var reopened = await h.models.Study.findById(study._id);
        expect(reopened.status).toBe("live");
        expect(reopened.closedBy).toBeNull();
        expect(reopened.closedAt).toBeNull();
        expect(reopened.completedCount).toBe(1);

        // Another invited participant can now complete and re-close at quota
        var comp3 = await h.complete(app, study, p3);
        expect(comp3.body.data.accepted).toBe(true);
        expect(comp3.body.data.studyStatus).toBe("closed");
        expect((await h.models.Study.findById(study._id)).completedCount).toBe(2);
    });

    test("concurrent or repeated rejections reject once and move money once", async function () {
        var initialBalance = 100000;
        var owner = await h.makeResearcher({ balanceCents: initialBalance });
        var study = await h.makeLiveStudy(owner, { quota: 2, incentiveCents: 1000 });
        var p1 = await h.makeParticipant();
        var p2 = await h.makeParticipant();
        var r1 = await h.invite(study, p1);
        await h.invite(study, p2);
        await h.complete(app, study, p1);
        await h.complete(app, study, p2);

        var calls = [];
        for (var i = 0; i < 5; i++) {
            calls.push(h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + r1._id + "/reject", { reason: "Duplicate answers" }));
        }
        var results = await Promise.all(calls);
        var successes = results.filter(function (r) { return r.body.ok; });
        var failures = results.filter(function (r) { return !r.body.ok; });
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(4);
        failures.forEach(function (f) { expect(f.body.error).toBe("alreadyrejected"); });

        // Sequential repeat also fails
        var seq = await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + r1._id + "/reject", { reason: "Again" });
        expect(seq.body.ok).toBe(false);
        expect(seq.body.error).toBe("alreadyrejected");

        expect((await h.models.Participant.findById(p1._id)).walletCents).toBe(0);
        expect((await h.models.Researcher.findById(owner._id)).balanceCents).toBe(initialBalance - 1120);
        expect((await h.models.Study.findById(study._id)).completedCount).toBe(1);
        expect(await h.models.LedgerEntry.countDocuments({ response: r1._id, kind: "payout_reversal" })).toBe(1);
        expect(await h.models.LedgerEntry.countDocuments({ response: r1._id, kind: "charge_refund" })).toBe(1);
    });

    test("takes back full payout even if participant already cashed out, keeping ledger invariant", async function () {
        var initialBalance = 50000;
        var owner = await h.makeResearcher({ balanceCents: initialBalance });
        await h.models.LedgerEntry.create({ researcher: owner._id, kind: "topup", amountCents: initialBalance });

        var study = await h.makeLiveStudy(owner, { quota: 3, incentiveCents: 1000 });
        var p = await h.makeParticipant();
        var r = await h.invite(study, p);
        await h.complete(app, study, p);

        // Simulate participant cashing out entire 1000 cents
        await h.models.Participant.updateOne({ _id: p._id }, { $inc: { walletCents: -1000 } });
        await h.models.LedgerEntry.create({ participant: p._id, kind: "cashout", amountCents: -1000 });

        var res = await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + r._id + "/reject", { reason: "Invalid data" });
        expect(res.body.ok).toBe(true);

        var afterP = await h.models.Participant.findById(p._id);
        var afterR = await h.models.Researcher.findById(owner._id);
        expect(afterP.walletCents).toBe(-1000);
        expect(afterR.balanceCents).toBe(initialBalance);
        expect(afterP.walletCents).toBe(await ledgerSumFor({ participant: p._id }));
        expect(afterR.balanceCents).toBe(await ledgerSumFor({ researcher: owner._id }));
    });

    test("does not reopen a study that was closed by the researcher before rejecting", async function () {
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner, { quota: 5, incentiveCents: 500 });
        var p = await h.makeParticipant();
        var r = await h.invite(study, p);
        await h.complete(app, study, p);

        await h.as(app, owner).post("/api/studies/" + study._id + "/close");
        var res = await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + r._id + "/reject", { reason: "Bad response" });
        expect(res.body.ok).toBe(true);

        var afterS = await h.models.Study.findById(study._id);
        expect(afterS.status).toBe("closed");
        expect(afterS.closedBy).toBe("researcher");
        expect(afterS.completedCount).toBe(0);
    });

    test("refuses survey resubmission from a rejected participant", async function () {
        var request = require("supertest");
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner, { quota: 2, incentiveCents: 500 });
        var p = await h.makeParticipant();
        var r = await h.invite(study, p);
        await h.complete(app, study, p, "evt-initial");

        await h.as(app, owner).post("/api/studies/" + study._id + "/responses/" + r._id + "/reject", { reason: "Straight-lining" });

        var startAgain = await request(app)
            .post("/api/hooks/survey-start")
            .set("x-hook-secret", process.env.HOOK_SECRET)
            .send({ studyId: String(study._id), participantId: String(p._id) });
        expect(startAgain.body.data).toEqual({ accepted: false, reason: "rejected" });

        var completeAgain = await h.complete(app, study, p, "evt-retry-after-reject");
        expect(completeAgain.body.data).toEqual({ accepted: false, reason: "rejected" });

        expect((await h.models.Participant.findById(p._id)).walletCents).toBe(0);
        expect((await h.models.Study.findById(study._id)).completedCount).toBe(0);
    });
});
