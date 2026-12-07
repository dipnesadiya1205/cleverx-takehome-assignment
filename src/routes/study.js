"use strict";

// Everything about studies lives here: CRUD, lifecycle, invites, responses,
// exports and the survey-tool hooks. Yes, it is long. Please keep related
// changes close to the code they touch.

var mongoose = require("mongoose");
var models = require("../models");
var handler = require("../lib/handler");
var auth = require("../lib/auth");
var pricing = require("../lib/pricing");
var mailer = require("../lib/mailer");
var fraud = require("../lib/fraud");
var processes = require("../lib/processes");
var logger = require("../lib/logger");

var fail = handler.fail;
var Study = models.Study;
var Response = models.Response;
var Participant = models.Participant;
var Researcher = models.Researcher;

var RESPONSE_STATUSES = ["invited", "started", "completed", "rejected", "screened_out"];
var MAX_INVITES_PER_CALL = 500;
var MAX_RESPONSES_PER_PAGE = 500;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isId(v) {
    return typeof v === "string" && v.length === 24 && mongoose.isValidObjectId(v);
}

function toInt(v) {
    if (typeof v === "number" && Number.isInteger(v)) return v;
    if (typeof v === "string" && /^-?\d+$/.test(v)) return parseInt(v, 10);
    return NaN;
}

function cleanString(v, max) {
    if (typeof v !== "string") return "";
    var s = v.trim();
    return s.length > max ? s.slice(0, max) : s;
}

function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanCountries(v) {
    if (!Array.isArray(v)) return [];
    var out = [];
    for (var i = 0; i < v.length && out.length < 50; i++) {
        if (typeof v[i] === "string" && /^[A-Za-z]{2}$/.test(v[i])) out.push(v[i].toUpperCase());
    }
    return out;
}

// Loads the study in the URL and makes sure it belongs to the caller.
async function loadOwnStudy(req) {
    if (!isId(req.params.id)) throw fail("notfound", 404);
    var study = await Study.findById(req.params.id);
    if (!study || String(study.owner) !== String(req.researcher._id)) throw fail("notfound", 404);
    return study;
}

function studyJson(s) {
    return {
        _id: String(s._id),
        title: s.title,
        description: s.description,
        surveyUrl: s.surveyUrl,
        status: s.status,
        closedBy: s.closedBy,
        quota: s.quota,
        incentiveCents: s.incentiveCents,
        chargePerCompleteCents: pricing.chargeFor(s.incentiveCents),
        completedCount: s.completedCount,
        inviteCap: s.inviteCap,
        targeting: { countries: (s.targeting && s.targeting.countries) || [] },
        launchedAt: s.launchedAt || null,
        closedAt: s.closedAt || null,
        closesAt: s.closesAt || null,
        clonedFrom: s.clonedFrom ? String(s.clonedFrom) : null,
        createdAt: s.createdAt
    };
}

function csvCell(v) {
    if (v === null || v === undefined) return "";
    var s = String(v);
    // keep spreadsheets from running formulas in exported cells
    if (/^[=+\-@]/.test(s)) s = "'" + s;
    if (/[",\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
}

function validateStudyFields(body, existing) {
    var out = {};
    if (body.title !== undefined) {
        out.title = cleanString(body.title, 200);
        if (!out.title) throw fail("invalidtitle");
    }
    if (body.description !== undefined) out.description = cleanString(body.description, 5000);
    if (body.surveyUrl !== undefined) {
        out.surveyUrl = cleanString(body.surveyUrl, 2000);
        if (out.surveyUrl && !/^https:\/\//i.test(out.surveyUrl)) throw fail("invalidsurveyurl");
    }
    if (body.quota !== undefined) {
        out.quota = toInt(body.quota);
        if (!(out.quota >= 1 && out.quota <= 10000)) throw fail("invalidquota");
    }
    if (body.incentiveCents !== undefined) {
        out.incentiveCents = toInt(body.incentiveCents);
        if (!(out.incentiveCents >= 100 && out.incentiveCents <= 50000)) throw fail("invalidincentive");
    }
    if (body.inviteCap !== undefined) {
        out.inviteCap = toInt(body.inviteCap);
        if (!(out.inviteCap >= 1 && out.inviteCap <= 5000)) throw fail("invalidinvitecap");
    }
    if (body.targeting !== undefined) {
        out.targeting = { countries: cleanCountries(body.targeting && body.targeting.countries) };
    }
    if (body.closesAt !== undefined) {
        if (body.closesAt === null || body.closesAt === "") {
            out.closesAt = null;
        } else {
            var d = new Date(body.closesAt);
            if (typeof body.closesAt !== "string" || isNaN(d.getTime())) throw fail("invalidclosesat");
            out.closesAt = d;
        }
    }
    if (existing && existing.status !== "draft") {
        // Once a study has launched only a few things may change.
        var allowed = ["title", "description", "quota", "closesAt"];
        Object.keys(out).forEach(function (k) {
            if (allowed.indexOf(k) === -1) throw fail("studylocked");
        });
        if (out.quota !== undefined && out.quota < existing.quota) throw fail("quotacannotshrink");
    }
    return out;
}

module.exports = function (app) {
    // -----------------------------------------------------------------------
    // list + CRUD
    // -----------------------------------------------------------------------

    // Dashboard list. One row per study with the numbers the dashboard shows.
    app.get(
        "/api/studies",
        auth.researcher,
        handler(async function (req) {
            if (req.query.q !== undefined && typeof req.query.q !== "string") throw fail("invalidquery");
            var q = typeof req.query.q === "string" ? cleanString(req.query.q, 200) : "";

            var hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
            var page = 1;
            var limit = 25;
            if (req.query.page !== undefined) {
                page = toInt(req.query.page);
                if (isNaN(page) || page < 1) throw fail("invalidpage");
            }
            if (req.query.limit !== undefined) {
                limit = toInt(req.query.limit);
                if (isNaN(limit) || limit < 1 || limit > 200) throw fail("invalidlimit");
            }

            var filter = { owner: req.researcher._id };
            if (q) {
                filter.title = { $regex: escapeRegex(q), $options: "i" };
            }

            var studyQuery = Study.find(filter)
                .sort({ createdAt: -1 })
                .select("title status closedBy quota incentiveCents createdAt")
                .lean();

            var studies;
            var total = null;
            if (hasPagination) {
                var results = await Promise.all([
                    Study.countDocuments(filter),
                    studyQuery.skip((page - 1) * limit).limit(limit)
                ]);
                total = results[0];
                studies = results[1];
            } else {
                studies = await studyQuery;
            }

            var studyIds = studies.map(function (s) { return s._id; });
            var invitedMap = {};
            var completedMap = {};
            var spendMap = {};
            var countriesMap = {};

            if (studyIds.length > 0) {
                var aggResults = await Promise.all([
                    Response.aggregate([
                        { $match: { study: { $in: studyIds } } },
                        {
                            $group: {
                                _id: { study: "$study", status: "$status" },
                                count: { $sum: 1 },
                                spendCents: { $sum: { $ifNull: ["$chargeCents", 0] } }
                            }
                        }
                    ]),
                    Response.aggregate([
                        { $match: { study: { $in: studyIds }, status: "completed" } },
                        {
                            $lookup: {
                                from: "participants",
                                localField: "participant",
                                foreignField: "_id",
                                pipeline: [{ $project: { country: 1 } }],
                                as: "p"
                            }
                        },
                        {
                            $addFields: {
                                countryRaw: { $ifNull: [{ $first: "$p.country" }, ""] }
                            }
                        },
                        {
                            $group: {
                                _id: {
                                    study: "$study",
                                    country: {
                                        $cond: [{ $eq: ["$countryRaw", ""] }, "??", "$countryRaw"]
                                    }
                                },
                                count: { $sum: 1 }
                            }
                        }
                    ])
                ]);

                aggResults[0].forEach(function (g) {
                    var sid = String(g._id.study);
                    invitedMap[sid] = (invitedMap[sid] || 0) + g.count;
                    if (g._id.status === "completed") {
                        completedMap[sid] = (completedMap[sid] || 0) + g.count;
                        spendMap[sid] = (spendMap[sid] || 0) + g.spendCents;
                    }
                });

                aggResults[1].forEach(function (g) {
                    var sid = String(g._id.study);
                    if (!countriesMap[sid]) countriesMap[sid] = {};
                    countriesMap[sid][g._id.country] = g.count;
                });
            }

            var rows = studies.map(function (s) {
                var sid = String(s._id);
                return {
                    _id: sid,
                    title: s.title,
                    status: s.status,
                    closedBy: s.closedBy,
                    quota: s.quota,
                    incentiveCents: s.incentiveCents,
                    invited: invitedMap[sid] || 0,
                    completes: completedMap[sid] || 0,
                    spendCents: spendMap[sid] || 0,
                    countries: countriesMap[sid] || {},
                    createdAt: s.createdAt
                };
            });

            if (hasPagination) {
                return {
                    studies: rows,
                    total: total,
                    page: page,
                    limit: limit,
                    totalPages: Math.max(1, Math.ceil(total / limit))
                };
            }
            return rows;
        })
    );

    app.post(
        "/api/studies",
        auth.researcher,
        handler(async function (req) {
            var body = req.body || {};
            if (body.title === undefined) throw fail("invalidtitle");
            var fields = validateStudyFields(body, null);
            fields.owner = req.researcher._id;
            fields.status = "draft";
            var study = await Study.create(fields);
            return studyJson(study);
        })
    );

    app.get(
        "/api/studies/:id",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            return studyJson(study);
        })
    );

    app.put(
        "/api/studies/:id",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (study.status === "closed") throw fail("studyclosed");
            var fields = validateStudyFields(req.body || {}, study);
            Object.keys(fields).forEach(function (k) {
                study[k] = fields[k];
            });
            await study.save();
            return studyJson(study);
        })
    );

    // Old per-study numbers for the mobile app (v2). The dashboard uses the
    // list above. TODO: remove once mobile v2 is gone.
    app.get(
        "/api/studies/:id/stats",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            var out = { quota: study.quota, completedCount: study.completedCount };
            for (var i = 0; i < RESPONSE_STATUSES.length; i++) {
                out[RESPONSE_STATUSES[i]] = await Response.countDocuments({ study: study._id, status: RESPONSE_STATUSES[i] });
            }
            return out;
        })
    );

    // -----------------------------------------------------------------------
    // lifecycle
    // -----------------------------------------------------------------------

    app.post(
        "/api/studies/:id/launch",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (study.status !== "draft") throw fail("notdraft");
            if (!study.surveyUrl) throw fail("missingsurveyurl");
            // The researcher must be able to pay for a full quota.
            var needed = study.quota * pricing.chargeFor(study.incentiveCents);
            var researcher = await Researcher.findById(req.researcher._id);
            if (researcher.balanceCents < needed) throw fail("insufficientbalance");
            var updated = await Study.findOneAndUpdate(
                { _id: study._id, owner: req.researcher._id, status: "draft" },
                { $set: { status: "live", launchedAt: new Date() } },
                { new: true }
            );
            if (!updated) throw fail("notdraft");
            return studyJson(updated);
        })
    );

    app.post(
        "/api/studies/:id/pause",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (study.status !== "live") throw fail("notlive");
            var updated = await Study.findOneAndUpdate(
                { _id: study._id, owner: req.researcher._id, status: "live" },
                { $set: { status: "paused" } },
                { new: true }
            );
            if (!updated) throw fail("notlive");
            return studyJson(updated);
        })
    );

    app.post(
        "/api/studies/:id/resume",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (study.status !== "paused") throw fail("notpaused");
            var updated = await Study.findOneAndUpdate(
                { _id: study._id, owner: req.researcher._id, status: "paused" },
                { $set: { status: "live" } },
                { new: true }
            );
            if (!updated) throw fail("notpaused");
            return studyJson(updated);
        })
    );

    app.post(
        "/api/studies/:id/close",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (study.status !== "live" && study.status !== "paused") throw fail("notopen");
            var updated = await Study.findOneAndUpdate(
                { _id: study._id, owner: req.researcher._id, status: { $in: ["live", "paused"] } },
                { $set: { status: "closed", closedBy: "researcher", closedAt: new Date() } },
                { new: true }
            );
            if (!updated) throw fail("notopen");
            return studyJson(updated);
        })
    );

    // Copies the set-up of a study into a new draft. Results, dates and
    // counters are not copied.
    app.post(
        "/api/studies/:id/clone",
        auth.researcher,
        handler(async function (req) {
            var source = await loadOwnStudy(req);
            var copy = await Study.create({
                owner: req.researcher._id,
                title: cleanString(source.title + " (copy)", 200),
                description: source.description,
                surveyUrl: source.surveyUrl,
                quota: source.quota,
                incentiveCents: source.incentiveCents,
                inviteCap: source.inviteCap,
                targeting: { countries: (source.targeting && source.targeting.countries) || [] },
                status: "draft",
                clonedFrom: source._id
            });
            return studyJson(copy);
        })
    );

    // -----------------------------------------------------------------------
    // invites
    // -----------------------------------------------------------------------

    // Body: { emails: ["a@b.c", ...] } and/or { participantIds: ["...", ...] }
    app.post(
        "/api/studies/:id/invite",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (study.status !== "live" && study.status !== "paused") throw fail("notopen");

            var body = req.body || {};
            var emails = Array.isArray(body.emails) ? body.emails : [];
            var ids = Array.isArray(body.participantIds) ? body.participantIds : [];
            if (emails.length + ids.length === 0) throw fail("nobodytoinvite");
            if (emails.length + ids.length > MAX_INVITES_PER_CALL) throw fail("toomany");

            var already = await Response.countDocuments({ study: study._id });
            if (already + emails.length + ids.length > study.inviteCap) throw fail("invitecap");

            var participants = [];
            var skipped = 0;
            var i;
            for (i = 0; i < emails.length; i++) {
                var email = typeof emails[i] === "string" ? emails[i].trim().toLowerCase() : "";
                if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
                    skipped++;
                    continue;
                }
                var p = await Participant.findOne({ email: email });
                if (!p) p = await Participant.create({ email: email, name: email.split("@")[0] });
                participants.push(p);
            }
            for (i = 0; i < ids.length; i++) {
                if (!isId(ids[i])) {
                    skipped++;
                    continue;
                }
                var byId = await Participant.findById(ids[i]);
                if (!byId) {
                    skipped++;
                    continue;
                }
                participants.push(byId);
            }

            var allowed = (study.targeting && study.targeting.countries) || [];
            var invited = 0;
            var alreadyInvited = 0;
            for (i = 0; i < participants.length; i++) {
                var person = participants[i];
                if (person.status === "blocked") {
                    skipped++;
                    continue;
                }
                if (allowed.length && allowed.indexOf(person.country) === -1) {
                    skipped++;
                    continue;
                }
                var existing = await Response.findOne({ study: study._id, participant: person._id });
                if (existing) {
                    alreadyInvited++;
                    continue;
                }
                try {
                    await Response.create({ study: study._id, participant: person._id, status: "invited", invitedAt: new Date() });
                } catch (err) {
                    if (err && err.code === 11000) {
                        alreadyInvited++;
                        continue;
                    }
                    throw err;
                }
                await mailer.send("invite", person, { studyId: String(study._id), title: study.title, surveyUrl: study.surveyUrl });
                invited++;
            }
            return { invited: invited, alreadyInvited: alreadyInvited, skipped: skipped };
        })
    );

    // -----------------------------------------------------------------------
    // responses
    // -----------------------------------------------------------------------

    app.get(
        "/api/studies/:id/responses",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);

            var filter = { study: study._id };
            if (req.query.status !== undefined) {
                if (RESPONSE_STATUSES.indexOf(req.query.status) === -1) throw fail("invalidstatus");
                filter.status = req.query.status;
            }

            var page = 1;
            var limit = MAX_RESPONSES_PER_PAGE;
            if (req.query.page !== undefined) {
                page = toInt(req.query.page);
                if (isNaN(page) || page < 1) throw fail("invalidpage");
            }
            if (req.query.limit !== undefined) {
                limit = toInt(req.query.limit);
                if (isNaN(limit) || limit < 1 || limit > MAX_RESPONSES_PER_PAGE) throw fail("invalidlimit");
            }

            var results = await Promise.all([
                Response.aggregate([
                    { $match: { study: study._id } },
                    { $group: { _id: "$status", count: { $sum: 1 } } }
                ]),
                Response.countDocuments(filter),
                Response.find(filter)
                    .sort({ updatedAt: -1 })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .populate("participant")
            ]);

            var counts = { total: 0, invited: 0, started: 0, completed: 0, rejected: 0, screened_out: 0 };
            results[0].forEach(function (g) {
                if (counts[g._id] !== undefined) counts[g._id] = g.count;
                counts.total += g.count;
            });
            var totalMatching = results[1];
            var responses = results[2];

            return {
                study: {
                    _id: String(study._id),
                    title: study.title,
                    status: study.status,
                    closedBy: study.closedBy,
                    quota: study.quota,
                    completedCount: study.completedCount,
                    incentiveCents: study.incentiveCents
                },
                counts: counts,
                pagination: {
                    page: page,
                    limit: limit,
                    total: totalMatching,
                    totalPages: Math.max(1, Math.ceil(totalMatching / limit))
                },
                responses: responses.map(function (r) {
                    var p = r.participant || {};
                    return {
                        _id: String(r._id),
                        status: r.status,
                        invitedAt: r.invitedAt || null,
                        startedAt: r.startedAt || null,
                        completedAt: r.completedAt || null,
                        rejectedAt: r.rejectedAt || null,
                        rejectionReason: r.rejectionReason || null,
                        payoutCents: r.payoutCents,
                        participant: {
                            _id: p._id ? String(p._id) : null,
                            name: p.name || "",
                            email: p.email || "",
                            country: p.country || ""
                        }
                    };
                })
            };
        })
    );

    app.post(
        "/api/studies/:id/responses/:responseId/reject",
        auth.researcher,
        handler(async function (req) {
            var study = await loadOwnStudy(req);
            if (!isId(req.params.responseId)) throw fail("notfound", 404);
            var body = req.body || {};
            var reason = typeof body.reason === "string" ? body.reason.trim() : "";
            if (reason.length < 1 || reason.length > 500) throw fail("invalidreason");

            var rejected = await processes.rejectResponse(study._id, req.params.responseId, reason);
            return {
                response: {
                    _id: String(rejected._id),
                    status: rejected.status,
                    rejectionReason: rejected.rejectionReason,
                    rejectedAt: rejected.rejectedAt
                }
            };
        })
    );

    app.get(
        "/api/studies/:id/export.csv",
        auth.researcher,
        handler(async function (req, res) {
            var study = await loadOwnStudy(req);

            var responses = await Response.find({ study: study._id }).sort({ createdAt: 1 }).populate("participant");
            var lines = ["name,email,country,status,invited_at,completed_at,payout"];
            for (var i = 0; i < responses.length; i++) {
                var r = responses[i];
                var p = r.participant || {};
                lines.push(
                    [
                        csvCell(p.name),
                        csvCell(p.email),
                        csvCell(p.country),
                        csvCell(r.status),
                        csvCell(r.invitedAt ? r.invitedAt.toISOString() : ""),
                        csvCell(r.completedAt ? r.completedAt.toISOString() : ""),
                        csvCell(((r.status === "completed" ? r.payoutCents : 0) / 100).toFixed(2))
                    ].join(",")
                );
            }
            res.set("Content-Type", "text/csv; charset=utf-8");
            res.set("Content-Disposition", 'attachment; filename="study-' + study._id + '.csv"');
            res.send(lines.join("\n") + "\n");
        })
    );

    // -----------------------------------------------------------------------
    // survey-tool hooks
    //
    // The survey tool calls these from its servers. It retries a call when we
    // take longer than 2 seconds to answer, so the same event can arrive more
    // than once.
    // -----------------------------------------------------------------------

    // Body: { studyId, participantId }
    app.post(
        "/api/hooks/survey-start",
        auth.hook,
        handler(async function (req) {
            var b = req.body || {};
            if (!isId(b.studyId) || !isId(b.participantId)) throw fail("invalidinput");
            var response = await Response.findOneAndUpdate(
                { study: b.studyId, participant: b.participantId, status: "invited" },
                { $set: { status: "started", startedAt: new Date() } },
                { new: true }
            );
            if (!response) {
                response = await Response.findOne({ study: b.studyId, participant: b.participantId });
                if (!response) return { accepted: false, reason: "notinvited" };
                if (response.status === "rejected") return { accepted: false, reason: "rejected" };
                if (response.status === "screened_out") return { accepted: false, reason: "screenedout" };
            }
            return { accepted: true, responseId: String(response._id) };
        })
    );

    // Body: { eventId, studyId, participantId }
    app.post(
        "/api/hooks/survey-complete",
        auth.hook,
        handler(async function (req) {
            var b = req.body || {};
            if (!isId(b.studyId) || !isId(b.participantId)) throw fail("invalidinput");
            var eventId = cleanString(b.eventId, 100);

            var study = await Study.findById(b.studyId);
            if (!study) throw fail("notfound", 404);
            if (study.status !== "live") return { accepted: false, reason: "studynotlive" };

            var response = await Response.findOne({ study: study._id, participant: b.participantId });
            if (!response) return { accepted: false, reason: "notinvited" };
            if (response.status === "completed") {
                // retry from the survey tool
                return { accepted: true, duplicate: true, responseId: String(response._id) };
            }
            if (response.status === "screened_out") return { accepted: false, reason: "screenedout" };
            if (response.status === "rejected") return { accepted: false, reason: "rejected" };

            var participant = await Participant.findById(response.participant);
            var verdict = await fraud.check(participant);
            if (!verdict.ok) {
                var screened = await Response.findOneAndUpdate(
                    { _id: response._id, status: { $in: ["invited", "started"] } },
                    { $set: { status: "screened_out" } },
                    { new: true }
                );
                if (!screened) {
                    var current = await Response.findById(response._id);
                    if (current && current.status === "completed") {
                        return { accepted: true, duplicate: true, responseId: String(current._id) };
                    }
                }
                logger.warn("screened out response " + response._id + " reason=" + verdict.reason);
                return { accepted: false, reason: "screenedout" };
            }

            if (study.completedCount >= study.quota) return { accepted: false, reason: "quotafull" };

            return processes.completeResponse(study, response, eventId);
        })
    );
};
