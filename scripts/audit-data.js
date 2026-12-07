"use strict";

// Read-only audit script to find data inconsistencies left by the completion
// and concurrency bugs (quota overruns, duplicate payouts/charges, and
// balance/wallet drift against ledger entries).
//
// Usage: MONGO_URL=mongodb://127.0.0.1:27027/panel?replicaSet=testset node scripts/audit-data.js

var db = require("../src/db");
var models = require("../src/models");

async function main() {
    var uri = process.env.MONGO_URL;
    if (!uri) {
        try {
            uri = require("../.dev.json").mongoUri;
        } catch (e) {
            throw new Error("Set MONGO_URL or start `npm run dev` first.");
        }
    }
    await db.connect(uri);

    var [studies, completedCounts, dupResponses, dupLedger, researcherMismatches, participantMismatches] = await Promise.all([
        models.Study.find({}).select("title owner status closedBy quota completedCount").lean(),
        models.Response.aggregate([
            { $match: { status: "completed" } },
            { $group: { _id: "$study", count: { $sum: 1 } } }
        ]),
        models.Response.aggregate([
            { $group: { _id: { study: "$study", participant: "$participant" }, count: { $sum: 1 }, ids: { $push: "$_id" }, statuses: { $push: "$status" } } },
            { $match: { count: { $gt: 1 } } }
        ]),
        models.LedgerEntry.aggregate([
            { $match: { response: { $ne: null }, kind: { $in: ["payout", "charge"] } } },
            { $group: { _id: { response: "$response", kind: "$kind" }, count: { $sum: 1 }, totalCents: { $sum: "$amountCents" } } },
            { $match: { count: { $gt: 1 } } }
        ]),
        models.Researcher.aggregate([
            { $lookup: { from: "ledgerentries", localField: "_id", foreignField: "researcher", as: "entries" } },
            { $project: { name: 1, apiToken: 1, balanceCents: 1, ledgerSum: { $sum: "$entries.amountCents" } } },
            { $match: { $expr: { $ne: ["$balanceCents", "$ledgerSum"] } } }
        ]),
        models.Participant.aggregate([
            { $lookup: { from: "ledgerentries", localField: "_id", foreignField: "participant", as: "entries" } },
            { $project: { name: 1, email: 1, walletCents: 1, ledgerSum: { $sum: "$entries.amountCents" } } },
            { $match: { $expr: { $ne: ["$walletCents", "$ledgerSum"] } } }
        ])
    ]);

    var countMap = {};
    completedCounts.forEach(function (c) { countMap[String(c._id)] = c.count; });

    var studyAnomalies = studies.filter(function (s) {
        var actual = countMap[String(s._id)] || 0;
        return actual > s.quota || s.completedCount !== actual;
    }).map(function (s) {
        return {
            _id: String(s._id),
            title: s.title,
            quota: s.quota,
            completedCount: s.completedCount,
            actualCompleted: countMap[String(s._id)] || 0
        };
    });

    console.log(JSON.stringify({
        studyAnomalies: studyAnomalies,
        duplicateStudyParticipantResponses: dupResponses,
        duplicateResponseLedgerEntries: dupLedger,
        researcherBalanceMismatches: researcherMismatches,
        participantWalletMismatches: participantMismatches
    }, null, 2));

    await db.disconnect();
}

main().catch(function (e) {
    console.error(e);
    process.exit(1);
});
