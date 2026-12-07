"use strict";

var mongoose = require("mongoose");

// One document per participant per study.
var ResponseSchema = new mongoose.Schema(
    {
        study: { type: mongoose.Schema.Types.ObjectId, ref: "Study", required: true, index: true },
        participant: { type: mongoose.Schema.Types.ObjectId, ref: "Participant", required: true },
        status: {
            type: String,
            enum: ["invited", "started", "completed", "rejected", "screened_out"],
            default: "invited"
        },
        invitedAt: Date,
        startedAt: Date,
        completedAt: Date,
        rejectedAt: Date,
        rejectionReason: String,
        // Set when the response completes.
        payoutCents: { type: Number, default: 0 },
        chargeCents: { type: Number, default: 0 },
        lastEventId: String
    },
    { timestamps: true }
);

ResponseSchema.index({ study: 1, participant: 1 }, { unique: true });
ResponseSchema.index({ study: 1, status: 1, updatedAt: -1 });

module.exports = mongoose.model("Response", ResponseSchema);
