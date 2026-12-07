"use strict";

var mongoose = require("mongoose");

// Append-only record of every money movement. Exactly one of participant /
// researcher is set. amountCents is signed: positive adds to the wallet or
// balance, negative takes from it.
var LedgerEntrySchema = new mongoose.Schema(
    {
        participant: { type: mongoose.Schema.Types.ObjectId, ref: "Participant", default: null, index: true },
        researcher: { type: mongoose.Schema.Types.ObjectId, ref: "Researcher", default: null, index: true },
        kind: { type: String, enum: ["payout", "cashout", "charge", "topup", "payout_reversal", "charge_refund"], required: true },
        amountCents: { type: Number, required: true },
        study: { type: mongoose.Schema.Types.ObjectId, ref: "Study", default: null },
        response: { type: mongoose.Schema.Types.ObjectId, ref: "Response", default: null },
        note: String
    },
    { timestamps: true }
);

LedgerEntrySchema.index(
    { response: 1, kind: 1 },
    {
        unique: true,
        partialFilterExpression: {
            response: { $type: "objectId" },
            kind: { $in: ["payout", "charge", "payout_reversal", "charge_refund"] }
        }
    }
);

module.exports = mongoose.model("LedgerEntry", LedgerEntrySchema);
