"use strict";

var request = require("supertest");
var h = require("./helpers");

var app;
beforeAll(async function () { app = await h.start(); });
afterAll(h.stop);
beforeEach(h.reset);

describe("survey-complete hook", function () {
    test("needs the hook secret", async function () {
        var res = await request(app).post("/api/hooks/survey-complete").send({});
        expect(res.status).toBe(401);
    });

    test("completes the response, pays the participant and charges the researcher", async function () {
        var owner = await h.makeResearcher({ balanceCents: 100000 });
        var study = await h.makeLiveStudy(owner, { incentiveCents: 1000 });
        var p = await h.makeParticipant();
        await h.invite(study, p);

        var res = await h.complete(app, study, p);
        expect(res.body.data).toMatchObject({ accepted: true, payoutCents: 1000, studyStatus: "live" });

        expect((await h.models.Participant.findById(p._id)).walletCents).toBe(1000);
        expect((await h.models.Researcher.findById(owner._id)).balanceCents).toBe(100000 - 1120);
        expect((await h.models.Study.findById(study._id)).completedCount).toBe(1);
        var entries = await h.models.LedgerEntry.find({}).sort({ kind: 1 });
        expect(entries.map(function (e) { return [e.kind, e.amountCents]; })).toEqual([["charge", -1120], ["payout", 1000]]);
    });

    test("ignores a duplicate completion event", async function () {
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner);
        var p = await h.makeParticipant();
        await h.invite(study, p);

        var first = await h.complete(app, study, p, "evt-1");
        var second = await h.complete(app, study, p, "evt-1");
        expect(first.body.data.accepted).toBe(true);
        expect(second.body.data).toMatchObject({ accepted: true, duplicate: true });

        expect((await h.models.Participant.findById(p._id)).walletCents).toBe(500);
        expect(await h.models.LedgerEntry.countDocuments({ kind: "payout" })).toBe(1);
    });

    test("does not accept completions beyond the quota and closes the study", async function () {
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner, { quota: 3 });
        var people = [];
        for (var i = 0; i < 5; i++) {
            var p = await h.makeParticipant();
            await h.invite(study, p);
            people.push(p);
        }

        var accepted = 0;
        for (var j = 0; j < people.length; j++) {
            var res = await h.complete(app, study, people[j]);
            if (res.body.data.accepted) accepted++;
        }
        expect(accepted).toBe(3);

        var after = await h.models.Study.findById(study._id);
        expect(after.completedCount).toBe(3);
        expect(after.status).toBe("closed");
        expect(after.closedBy).toBe("quota");
        expect(await h.models.Response.countDocuments({ study: study._id, status: "completed" })).toBe(3);
    });

    test("refuses people who were not invited and blocked participants", async function () {
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner);
        var stranger = await h.makeParticipant();
        var blocked = await h.makeParticipant({ status: "blocked" });
        await h.invite(study, blocked);

        expect((await h.complete(app, study, stranger)).body.data).toEqual({ accepted: false, reason: "notinvited" });
        expect((await h.complete(app, study, blocked)).body.data).toEqual({ accepted: false, reason: "screenedout" });
        expect((await h.models.Participant.findById(blocked._id)).walletCents).toBe(0);
    });

    test("refuses completions for a study that is not live", async function () {
        var owner = await h.makeResearcher();
        var study = await h.makeLiveStudy(owner, { status: "paused" });
        var p = await h.makeParticipant();
        await h.invite(study, p);
        expect((await h.complete(app, study, p)).body.data).toEqual({ accepted: false, reason: "studynotlive" });
    });

    test("concurrent duplicate completions pay and charge only once", async function () {
        var owner = await h.makeResearcher({ balanceCents: 100000 });
        var study = await h.makeLiveStudy(owner, { quota: 5, incentiveCents: 1500 });
        var p = await h.makeParticipant();
        await h.invite(study, p);

        var calls = [];
        for (var i = 0; i < 10; i++) {
            calls.push(h.complete(app, study, p, "evt-dup"));
        }
        var results = await Promise.all(calls);
        var freshCount = results.filter(function (r) { return r.body.ok && r.body.data.accepted && !r.body.data.duplicate; }).length;
        expect(freshCount).toBe(1);

        var afterStudy = await h.models.Study.findById(study._id);
        expect(afterStudy.completedCount).toBe(1);
        expect((await h.models.Participant.findById(p._id)).walletCents).toBe(1500);
        expect((await h.models.Researcher.findById(owner._id)).balanceCents).toBe(100000 - 1680);
        expect(await h.models.LedgerEntry.countDocuments({ response: { $ne: null }, kind: "payout" })).toBe(1);
        expect(await h.models.LedgerEntry.countDocuments({ response: { $ne: null }, kind: "charge" })).toBe(1);
    });

    test("concurrent completions with retries never exceed quota or lose balance updates", async function () {
        var initialBalance = 1000000;
        var owner = await h.makeResearcher({ balanceCents: initialBalance });
        var study = await h.makeLiveStudy(owner, { quota: 15, incentiveCents: 1000 });
        var people = [];
        for (var i = 0; i < 30; i++) {
            var p = await h.makeParticipant();
            await h.invite(study, p);
            people.push(p);
        }

        var calls = [];
        people.forEach(function (person, idx) {
            calls.push(h.complete(app, study, person, "evt-" + idx));
            calls.push(h.complete(app, study, person, "evt-" + idx));
        });
        var responses = await Promise.all(calls);
        responses.forEach(function (r) {
            expect(r.status).toBe(200);
            expect(r.body.ok).toBe(true);
        });

        var afterStudy = await h.models.Study.findById(study._id);
        expect(afterStudy.completedCount).toBe(15);
        expect(afterStudy.status).toBe("closed");
        expect(afterStudy.closedBy).toBe("quota");
        expect(await h.models.Response.countDocuments({ study: study._id, status: "completed" })).toBe(15);

        var payouts = await h.models.LedgerEntry.find({ study: study._id, kind: "payout" });
        var charges = await h.models.LedgerEntry.find({ study: study._id, kind: "charge" });
        expect(payouts).toHaveLength(15);
        expect(charges).toHaveLength(15);

        var chargeSum = charges.reduce(function (sum, e) { return sum + e.amountCents; }, 0);
        var afterOwner = await h.models.Researcher.findById(owner._id);
        expect(afterOwner.balanceCents).toBe(initialBalance + chargeSum);
        expect(afterOwner.balanceCents).toBe(initialBalance - 15 * 1120);
    });

    test("concurrent completions across studies for same participant and researcher keep wallet and balance exact", async function () {
        var initialBalance = 500000;
        var owner = await h.makeResearcher({ balanceCents: initialBalance });
        var p = await h.makeParticipant();
        var studies = [];
        for (var i = 0; i < 5; i++) {
            var s = await h.makeLiveStudy(owner, { quota: 5, incentiveCents: 500 });
            await h.invite(s, p);
            studies.push(s);
        }

        await Promise.all(studies.map(function (s, idx) {
            return h.complete(app, s, p, "cross-" + idx);
        }));

        var afterP = await h.models.Participant.findById(p._id);
        var afterR = await h.models.Researcher.findById(owner._id);
        expect(afterP.walletCents).toBe(2500);
        expect(afterR.balanceCents).toBe(initialBalance - 5 * 560);
    });
});
