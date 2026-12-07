"use strict";

// Shared business logic. Called from routes and from the cron in server.js.

var mongoose = require("mongoose");
var models = require("../models");
var pricing = require("./pricing");
var mailer = require("./mailer");
var logger = require("./logger");
var fail = require("./handler").fail;

var Study = models.Study;
var Response = models.Response;
var Participant = models.Participant;
var Researcher = models.Researcher;
var LedgerEntry = models.LedgerEntry;

// ---------------------------------------------------------------------------
// money
// ---------------------------------------------------------------------------

async function payParticipant(participantId, amountCents, response, study, session) {
    var opts = { new: true };
    if (session) opts.session = session;
    var participant = await Participant.findOneAndUpdate(
        { _id: participantId },
        { $inc: { walletCents: amountCents } },
        opts
    );
    if (!participant) {
        logger.warn("payParticipant: participant missing " + participantId);
        return null;
    }
    var entry = {
        participant: participant._id,
        kind: "payout",
        amountCents: amountCents,
        study: study._id,
        response: response._id,
        note: "Completed: " + study.title
    };
    if (session) {
        await LedgerEntry.create([entry], { session: session });
    } else {
        await LedgerEntry.create(entry);
    }
    logger.info("payout " + amountCents + " to " + participant.email + " wallet=" + participant.walletCents);
    return participant;
}

async function chargeResearcher(researcherId, amountCents, response, study, session) {
    var opts = { new: true };
    if (session) opts.session = session;
    var researcher = await Researcher.findOneAndUpdate(
        { _id: researcherId },
        { $inc: { balanceCents: -amountCents } },
        opts
    );
    if (!researcher) {
        logger.warn("chargeResearcher: researcher missing " + researcherId);
        return null;
    }
    var entry = {
        researcher: researcher._id,
        kind: "charge",
        amountCents: -amountCents,
        study: study._id,
        response: response._id,
        note: "Completed response: " + study.title
    };
    if (session) {
        await LedgerEntry.create([entry], { session: session });
    } else {
        await LedgerEntry.create(entry);
    }
    return researcher;
}

// ---------------------------------------------------------------------------
// completion
// ---------------------------------------------------------------------------

// Marks the response completed, counts it against the quota, pays the
// participant and charges the researcher inside a single transaction.
async function completeResponse(study, response, eventId) {
    var session = await mongoose.startSession();
    var result = null;
    try {
        await session.withTransaction(async function () {
            var now = new Date();
            var freshStudy = await Study.findById(study._id).session(session);
            if (!freshStudy || freshStudy.status !== "live") {
                result = { accepted: false, reason: "studynotlive" };
                return;
            }

            var freshResponse = await Response.findById(response._id).session(session);
            if (!freshResponse) {
                result = { accepted: false, reason: "notinvited" };
                return;
            }
            if (freshResponse.status === "completed") {
                result = { accepted: true, duplicate: true, responseId: String(freshResponse._id) };
                return;
            }
            if (freshResponse.status === "screened_out") {
                result = { accepted: false, reason: "screenedout" };
                return;
            }
            if (freshResponse.status === "rejected") {
                result = { accepted: false, reason: "rejected" };
                return;
            }

            if (freshStudy.completedCount >= freshStudy.quota) {
                result = { accepted: false, reason: "quotafull" };
                return;
            }

            var payout = freshStudy.incentiveCents;
            var charge = pricing.chargeFor(freshStudy.incentiveCents);

            var claimed = await Response.findOneAndUpdate(
                { _id: freshResponse._id, status: { $in: ["invited", "started"] } },
                {
                    $set: {
                        status: "completed",
                        completedAt: now,
                        payoutCents: payout,
                        chargeCents: charge,
                        lastEventId: eventId || freshResponse.lastEventId
                    }
                },
                { new: true, session: session }
            );
            if (!claimed) {
                result = { accepted: false, reason: "notinvited" };
                return;
            }

            var updatedStudy = await Study.findOneAndUpdate(
                {
                    _id: freshStudy._id,
                    status: "live",
                    $expr: { $lt: ["$completedCount", "$quota"] }
                },
                { $inc: { completedCount: 1 } },
                { new: true, session: session }
            );
            if (!updatedStudy) {
                var abortErr = new Error("quota_or_status_changed");
                abortErr.isAbort = true;
                abortErr.reason = freshStudy.status !== "live" ? "studynotlive" : "quotafull";
                throw abortErr;
            }

            if (updatedStudy.completedCount >= updatedStudy.quota) {
                updatedStudy = await Study.findOneAndUpdate(
                    { _id: updatedStudy._id, status: "live" },
                    { $set: { status: "closed", closedBy: "quota", closedAt: now } },
                    { new: true, session: session }
                ) || updatedStudy;
            }

            await payParticipant(claimed.participant, payout, claimed, updatedStudy, session);
            await chargeResearcher(updatedStudy.owner, charge, claimed, updatedStudy, session);

            result = {
                accepted: true,
                responseId: String(claimed._id),
                payoutCents: payout,
                studyStatus: updatedStudy.status
            };
        });
    } catch (e) {
        if (e && e.isAbort) {
            return { accepted: false, reason: e.reason };
        }
        throw e;
    } finally {
        await session.endSession();
    }
    return result;
}

// Rejects a completed response, reverses the participant payout and researcher
// charge in full, updates completedCount, and reopens quota-closed studies.
async function rejectResponse(studyId, responseId, reason) {
    var session = await mongoose.startSession();
    var rejected = null;
    try {
        await session.withTransaction(async function () {
            var now = new Date();
            var study = await Study.findById(studyId).session(session);
            if (!study) throw fail("notfound", 404);

            var response = await Response.findOne({ _id: responseId, study: study._id }).session(session);
            if (!response) throw fail("notfound", 404);
            if (response.status === "rejected") throw fail("alreadyrejected");
            if (response.status !== "completed") throw fail("notcompleted");

            var claimed = await Response.findOneAndUpdate(
                { _id: response._id, study: study._id, status: "completed" },
                { $set: { status: "rejected", rejectionReason: reason, rejectedAt: now } },
                { new: true, session: session }
            );
            if (!claimed) throw fail("alreadyrejected");

            var payout = claimed.payoutCents || 0;
            var charge = claimed.chargeCents || 0;

            if (payout > 0) {
                var participant = await Participant.findOneAndUpdate(
                    { _id: claimed.participant },
                    { $inc: { walletCents: -payout } },
                    { new: true, session: session }
                );
                if (participant) {
                    await LedgerEntry.create(
                        [{
                            participant: participant._id,
                            kind: "payout_reversal",
                            amountCents: -payout,
                            study: study._id,
                            response: claimed._id,
                            note: "Rejected: " + study.title
                        }],
                        { session: session }
                    );
                }
            }

            if (charge > 0) {
                var researcher = await Researcher.findOneAndUpdate(
                    { _id: study.owner },
                    { $inc: { balanceCents: charge } },
                    { new: true, session: session }
                );
                if (researcher) {
                    await LedgerEntry.create(
                        [{
                            researcher: researcher._id,
                            kind: "charge_refund",
                            amountCents: charge,
                            study: study._id,
                            response: claimed._id,
                            note: "Refunded rejected response: " + study.title
                        }],
                        { session: session }
                    );
                }
            }

            var actualCompleted = await Response.countDocuments({ study: study._id, status: "completed" }).session(session);
            var studyUpdate = { completedCount: actualCompleted };
            if (study.status === "closed" && study.closedBy === "quota" && actualCompleted < study.quota) {
                if (study.closesAt && study.closesAt <= now) {
                    studyUpdate.closedBy = "expiry";
                } else {
                    studyUpdate.status = "live";
                    studyUpdate.closedBy = null;
                    studyUpdate.closedAt = null;
                }
            }
            await Study.updateOne({ _id: study._id }, { $set: studyUpdate }, { session: session });

            rejected = claimed;
        });
    } finally {
        await session.endSession();
    }
    return rejected;
}

// ---------------------------------------------------------------------------
// cron
// ---------------------------------------------------------------------------

// Closes live studies whose closesAt has passed.
async function closeExpiredStudies(now) {
    now = now || new Date();
    var res = await Study.updateMany(
        { status: { $in: ["live", "paused"] }, closesAt: { $lte: now } },
        { $set: { status: "closed", closedBy: "expiry", closedAt: now } }
    );
    if (res.modifiedCount > 0) {
        logger.info("closed expired studies count=" + res.modifiedCount);
    }
    return res.modifiedCount;
}

// Nudges people who were invited more than 3 days ago and never started.
async function sendReminders(now) {
    now = now || new Date();
    var cutoff = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    var live = await Study.find({ status: "live" }).select("_id title surveyUrl");
    var sent = 0;
    for (var i = 0; i < live.length; i++) {
        var pending = await Response.find({ study: live[i]._id, status: "invited", invitedAt: { $lte: cutoff } })
            .limit(200)
            .populate("participant");
        for (var j = 0; j < pending.length; j++) {
            if (!pending[j].participant) continue;
            await mailer.send("reminder", pending[j].participant, { studyId: String(live[i]._id), title: live[i].title });
            sent++;
        }
    }
    return sent;
}

var CRONS = [
    { name: "closeExpiredStudies", everyMs: 5 * 60 * 1000, run: closeExpiredStudies },
    { name: "sendReminders", everyMs: 60 * 60 * 1000, run: sendReminders }
];

function startCrons() {
    return CRONS.map(function (c) {
        var t = setInterval(function () {
            c.run().catch(function (e) {
                logger.error("cron " + c.name + " failed", e && e.stack);
            });
        }, c.everyMs);
        if (t.unref) t.unref();
        return t;
    });
}

module.exports = {
    payParticipant: payParticipant,
    chargeResearcher: chargeResearcher,
    completeResponse: completeResponse,
    rejectResponse: rejectResponse,
    closeExpiredStudies: closeExpiredStudies,
    sendReminders: sendReminders,
    startCrons: startCrons
};
