const Candidate = require('../models/Candidate');
const Role = require('../models/Role');
const { buildHistoryEntries } = require('../utils/history');
const registry = require('../utils/employmentRegistry');
const { parseResumeText, nameFromFileName } = require('../utils/resumeParser');
const { clear: clearResponseCache } = require('../utils/responseCache');
const { buildTermRegex } = require('../utils/termMatch');

const STOP_WORDS = new Set([
  'the','and','for','with','that','this','have','from','they','will','would','there','their','what','about','which',
  'when','make','can','like','time','just','know','take','people','into','year','also','your','good','some','could',
  'them','other','than','then','look','only','come','over','think','also','back','after','use','two','how','our',
  'work','first','well','way','even','new','want','because','any','these','give','day','most','used','through',
  'being','position','team','role','join','work','working','looking','candidate','skills','experience','required',
  'preferred','qualifications','responsibilities','requirements','job','description','apply','click','send','email',
  'contact','resume','cv','profile','company','opportunity','opportunities','career','careers','location','locations'
]);

function extractKeywords(text) {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9+#.\-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

function analyzeMatch(candidate, role) {
  const desc = role.description || '';
  const descLower = desc.toLowerCase();
  const candidateSkills = (candidate.skills || []).map((s) => s.toLowerCase());
  const candidateLocation = (candidate.location || '').toLowerCase().trim();
  const candidateEmpType = (candidate.employmentType || '').toLowerCase();
  const roleEmpType = (role.empType || '').toLowerCase();
  const candidateExp = Number(candidate.yearsOfExperience) || 0;
  const ctcCurrent = Number(candidate.ctcCurrent) || 0;
  const ctcExpected = Number(candidate.ctcExpected) || 0;

  const descKeywords = extractKeywords(desc);
  const uniqueDescKeywords = [...new Set(descKeywords)];

  const matchedSkills = candidateSkills.filter((skill) =>
    uniqueDescKeywords.some((kw) => skill.includes(kw) || kw.includes(skill))
  );

  const skillsScore = candidateSkills.length > 0 ? Math.round((matchedSkills.length / candidateSkills.length) * 40) : 0;

  const locationScore = candidateLocation && descLower.includes(candidateLocation) ? 20 : candidateLocation ? 5 : 10;

  const empScore = candidateEmpType && roleEmpType && candidateEmpType === roleEmpType ? 20 : 0;

  let requiredExp = 2;
  if (descLower.includes('senior') || descLower.includes('lead') || descLower.includes('manager') || descLower.includes('head')) requiredExp = 5;
  else if (descLower.includes('mid') || descLower.includes('intermediate')) requiredExp = 3;
  else if (descLower.includes('junior') || descLower.includes('entry') || descLower.includes('fresher') || descLower.includes('intern')) requiredExp = 1;

  const expDiff = Math.abs(candidateExp - requiredExp);
  const expScore = expDiff === 0 ? 20 : expDiff <= 1 ? 15 : expDiff <= 2 ? 10 : expDiff <= 3 ? 5 : 0;

  let ctcScore = 10;
  if (ctcCurrent > 0 && ctcExpected > 0) {
    const hike = (ctcExpected - ctcCurrent) / ctcCurrent;
    if (hike < 0) ctcScore = 0;
    else if (hike > 1) ctcScore = 2;
    else if (hike > 0.6) ctcScore = 5;
    else if (hike > 0.3) ctcScore = 8;
    else ctcScore = 10;
  } else if (ctcExpected === 0 && ctcCurrent === 0) {
    ctcScore = 5;
  }

  const total = Math.min(100, skillsScore + locationScore + empScore + expScore + ctcScore);
  const rating = Number((total / 10).toFixed(1));

  return {
    score: Math.min(10, rating),
    breakdown: {
      skills: { matched: matchedSkills.length, total: candidateSkills.length, score: skillsScore, max: 40 },
      location: { match: candidateLocation && descLower.includes(candidateLocation), score: locationScore, max: 20 },
      employmentType: { match: candidateEmpType === roleEmpType, score: empScore, max: 20 },
      experience: { candidate: candidateExp, required: requiredExp, score: expScore, max: 20 },
      ctc: { current: ctcCurrent, expected: ctcExpected, score: ctcScore, max: 10 }
    },
    maxScore: 10
  };
}

// POST /api/candidates/:id/analyze
// Compares candidate profile against the linked role description and returns
// an automated match score (0-10) plus a per-criterion breakdown.
exports.analyzeCandidate = async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) {
      return res.status(404).json({ success: false, message: 'Candidate not found.' });
    }

    const role = await Role.findOne({ code: candidate.roleCode });
    if (!role) {
      return res.status(404).json({ success: false, message: 'Role not found for candidate\'s role code.' });
    }

    const result = analyzeMatch(candidate, role);
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while analyzing candidate.' });
  }
};

exports.analyzeBulk = async (req, res) => {
  try {
    const { candidateIds } = req.body;
    if (!candidateIds || candidateIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Please select candidates to analyze.' });
    }

    // The screener scores at most 100 resumes per call and a request must finish before the
    // proxy times out, so the pool sends big selections in small chunks.
    if (candidateIds.length > 100) {
      return res.status(400).json({ success: false, message: 'Analyze at most 100 candidates per request.' });
    }

    const candidates = await Candidate.find({ _id: { $in: candidateIds } }).sort({ createdAt: -1 });
    if (candidates.length === 0) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }

    const roleCodes = [...new Set(candidates.map((c) => (c.roleCode || '').toUpperCase().trim()))];
    if (roleCodes.length === 0 || roleCodes[0] === '' || roleCodes.length > 1) {
      const found = roleCodes.filter((r) => r !== '').join(', ') || 'none';
      return res.status(400).json({ success: false, message: `Selected candidates must belong to the same role code for analysis. Found: ${found}.` });
    }

    const roleCode = roleCodes[0];
    const role = await Role.findOne({ code: roleCode });
    if (!role || !role.description) {
      return res.status(400).json({ success: false, message: `No job description found for role code: ${roleCode}. Please add a description to the role first.` });
    }

    const { scoreResumes } = require('../services/resumeAnalyzerService');
    const { fetchResumeText } = require('../services/resumeFetchService');

    // Sheet-imported candidates only have a resume link. Fetch and read it the first time,
    // keep the text on the candidate so later runs skip the download.
    const fetchErrors = {};
    const needFetch = candidates.filter((c) => !c.resumeText && /^https?:\/\//i.test(c.resumeUrl || ''));
    for (let i = 0; i < needFetch.length; i += 5) {
      await Promise.all(needFetch.slice(i, i + 5).map(async (c) => {
        const r = await fetchResumeText(c.resumeUrl);
        if (r.text) {
          c.resumeText = r.text;
          await Candidate.updateOne({ _id: c._id }, { $set: { resumeText: r.text } });
        } else {
          fetchErrors[c._id.toString()] = r.error;
        }
      }));
    }

    const resumes = candidates
      .filter((c) => c.resumeText)
      .map((c) => ({ id: c._id.toString(), resume_text: c.resumeText }));
    const unreadable = Object.entries(fetchErrors).map(([id, error]) => ({ candidateId: id, score: null, error }));

    if (resumes.length === 0) {
      return res.status(200).json({ success: true, count: unreadable.length, data: unreadable, message: unreadable.length ? undefined : 'No resume text available for selected candidates. Ensure resumes were uploaded/parsed.' });
    }

    try {
      const results = await scoreResumes(role.description, resumes, role.criteria || [], role.jdWeight || 0);
      const data = results.map((r) => ({
        candidateId: r.id,
        score: r.error ? null : Number((r.result.score / 10).toFixed(1)),
        // Per-criterion scores stay on the analyzer's 0-100 scale; only present when the role has a rubric.
        breakdown: r.error ? undefined : r.result.criteria_breakdown,
        error: r.error
      }));

      // Auto-save every score as soon as it is generated (no separate "Save Scores" step). Only the rating and
      // its timestamp are set, so a manual skillScore/experienceScore on the candidate is left untouched.
      // Best-effort: a failed save is logged but never blocks returning the scores to the recruiter.
      const scoredAt = new Date();
      const saveOps = data
        .filter((d) => d.score != null)
        .map((d) => ({ updateOne: { filter: { _id: d.candidateId }, update: { $set: { 'score.suitabilityRating': d.score, 'score.scoredAt': scoredAt } } } }));
      if (saveOps.length) {
        try {
          await Candidate.bulkWrite(saveOps);
        } catch (saveErr) {
          console.error('Could not auto-save analyzer scores:', saveErr.message);
        }
      }

      return res.status(200).json({ success: true, count: data.length + unreadable.length, data: [...data, ...unreadable] });
    } catch (analyzerErr) {
      console.error('Resume analyzer service error:', analyzerErr);
      return res.status(500).json({ success: false, message: `Resume analyzer failed: ${analyzerErr.message}` });
    }
  } catch (err) {
    console.error('Bulk analyze error:', err);
    return res.status(500).json({ success: false, message: 'Server error while bulk analyzing candidates.' });
  }
};

// POST /api/candidates/apply
exports.applyCandidate = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Resume PDF is required.' });
    }

    const {
      fullName, email, phone, location, roleCode, employmentType,
      yearsOfExperience, ctcCurrent, ctcExpected, noticePeriod,
      skills, generalRemarks, source
    } = req.body;

    if (!fullName || !email || !phone || !roleCode || !yearsOfExperience) {
      return res.status(400).json({ success: false, message: 'Missing required fields.' });
    }

    // Duplicate email check
    const existing = await Candidate.findOne({ email: email.toLowerCase().trim() });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `A candidate with email "${email}" has already applied (Status: ${existing.status}).`
      });
    }

    const skillsArray = Array.isArray(skills)
      ? skills
      : (skills || '').split(',').map((s) => s.trim()).filter(Boolean);

    let resumeText = '';
    let parsedData = {};
    try {
      parsedData = await parseResumeText(req.file.buffer);
      resumeText = parsedData.resumeText || '';
    } catch (err) {
      console.error('Failed to parse resume PDF for text extraction:', err.message);
    }

    const candidate = await Candidate.create({
      fullName: fullName || parsedData.fullName,
      email: (email || parsedData.email || '').toLowerCase().trim(),
      phone: phone || parsedData.phone || '',
      location: location || parsedData.location || '',
      roleCode: (roleCode || '').toUpperCase().trim(),
      employmentType: (roleCode || '').toUpperCase().trim().startsWith('F')
        ? 'Freelance'
        : (employmentType || parsedData.employmentType || 'Full-Time'),
      yearsOfExperience: Number(yearsOfExperience) || parsedData.yearsOfExperience || 0,
      ctcCurrent: Number(ctcCurrent) || parsedData.ctcCurrent || 0,
      ctcExpected: Number(ctcExpected) || parsedData.ctcExpected || 0,
      noticePeriod: noticePeriod || parsedData.noticePeriod || '',
      skills: skillsArray.length > 0 ? skillsArray : parsedData.skills || [],
      resumeData: req.file.buffer,
      resumeText,
      generalRemarks,
      source: source || 'Website'
    });
    candidate.resumeUrl = `/api/candidates/${candidate._id}/resume`;
    await candidate.save();

    return res.status(201).json({ success: true, message: 'Application submitted successfully.', data: candidate });
  } catch (err) {
    if (err.message === 'ONLY_PDF_ALLOWED') {
      return res.status(400).json({ success: false, message: 'Only PDF files are allowed for resumes.' });
    }
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while submitting application.' });
  }
};

// GET /api/candidates?roleCode=&status=&minExperience=&maxExperience=&source=&employmentType=&minSuitability=&maxSuitability=&screeningInterview=&calendlyLinkSent=&calendlyLinkStatus=&ndaIca=&slackStatus=&bootcampAttempts=&bootcampStatus=&onboarding=&project=&projectStatus=
exports.getCandidates = async (req, res) => {
  try {
    const {
      roleCode, status, minExperience, maxExperience, source, employmentType,
      minSuitability, maxSuitability, screeningInterview, calendlyLinkSent, calendlyLinkStatus,
      ndaIca, slackStatus, bootcampAttempts, bootcampStatus, onboarding,
      project, projectStatus, options, optionValue, q, page, limit, idsOnly, startDate, endDate
    } = req.query;
    const filter = {};

    const normalizedRoleCode = roleCode ? roleCode.toUpperCase().trim() : '';
    if (normalizedRoleCode) filter.roleCode = normalizedRoleCode;

    // Role codes starting with "F" are Freelance (formerly FREELANCE CODING) regardless of what the
    // stored employmentType says — this keeps historical rows correct before
    // they're backfilled by scripts/migrateFreelance.js.
    // Role codes starting with "M" are MEDICAL HIRING regardless of what the
    // stored employmentType says.
    if (normalizedRoleCode.startsWith('F')) {
      filter.$or = [
        { employmentType: { $in: ['Freelance', 'FREELANCE CODING'] } },
        { roleCode: { $regex: '^F', $options: 'i' } }
      ];
    } else if (normalizedRoleCode.startsWith('M')) {
      filter.$or = [
        { employmentType: 'Medical Hiring' },
        { roleCode: { $regex: '^M', $options: 'i' } }
      ];
    } else if (employmentType === 'Medical Hiring') {
      filter.$or = [
        { employmentType: 'Medical Hiring' },
        { roleCode: { $regex: '^M', $options: 'i' } }
      ];
    } else if (employmentType === 'FREELANCE CODING' || employmentType === 'Contract') {
      filter.$or = [
        { employmentType: { $in: ['FREELANCE CODING', 'Contract'] } },
        { roleCode: { $regex: '^F', $options: 'i' } }
      ];
    } else if (employmentType === 'Freelance' || employmentType === 'Freelance/Contract') {
      // Independent of role code: exact match on the stored type.
      filter.employmentType = employmentType;
    } else if (employmentType) {
      // Any other registered type (Full-Time, Part-Time, Internship, ...): exact match.
      filter.employmentType = employmentType;
    }

    if (status) filter.status = status;
    if (source) filter.source = source;
    if (minExperience || maxExperience) {
      filter.yearsOfExperience = {};
      if (minExperience) filter.yearsOfExperience.$gte = Number(minExperience);
      if (maxExperience) filter.yearsOfExperience.$lte = Number(maxExperience);
    }
    // Import window: createdAt is when the candidate was added to the ATS. A bare YYYY-MM-DD
    // end date covers that whole (UTC) day; the pool sends full ISO times for the user's local day.
    if (startDate || endDate) {
      const parseDate = (v, isEnd) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T${isEnd ? '23:59:59.999' : '00:00:00.000'}Z` : v);
      const from = startDate ? parseDate(String(startDate), false) : null;
      const to = endDate ? parseDate(String(endDate), true) : null;
      if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
        return res.status(400).json({ success: false, message: 'startDate / endDate must be valid dates.' });
      }
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = from;
      if (to) filter.createdAt.$lte = to;
    }
    // Resume Analyzer score (0-10), inclusive. min/max can be combined for a "between" range; candidates
    // with no saved score never match (a missing field fails $gte/$lte).
    if (minSuitability || maxSuitability) {
      filter['score.suitabilityRating'] = {};
      if (minSuitability) filter['score.suitabilityRating'].$gte = Number(minSuitability);
      if (maxSuitability) filter['score.suitabilityRating'].$lte = Number(maxSuitability);
    }
    if (screeningInterview) filter.screeningInterview = screeningInterview;
    if (calendlyLinkSent) filter.calendlyLinkSent = calendlyLinkSent;
    if (calendlyLinkStatus) filter.calendlyLinkStatus = calendlyLinkStatus;
    if (ndaIca) filter.ndaIca = ndaIca;
    if (slackStatus) filter.slackStatus = slackStatus;
    if (bootcampAttempts) filter.bootcampAttempts = bootcampAttempts;
    if (bootcampStatus) filter.bootcampStatus = bootcampStatus;
    if (onboarding) filter.onboarding = onboarding;
    if (project) filter.project = project;
    if (projectStatus) filter.projectStatus = projectStatus;
    if (options) {
      if (options === 'interviewRounds') {
        // Per-round map: "has a value" = any round other than blank / "Not set".
        const roundVals = { $objectToArray: { $ifNull: ['$interviewRounds', {}] } };
        const cond = optionValue
          ? { $eq: ['$$this.v', optionValue] }
          : { $and: [{ $ne: ['$$this.v', null] }, { $ne: ['$$this.v', ''] }, { $ne: ['$$this.v', 'Not set'] }] };
        filter.$expr = { $gt: [{ $size: { $filter: { input: roundVals, cond } } }, 0] };
      } else if (options === 'bootcampBatch') {
        // "All" = listed in any batch; otherwise a specific batch label.
        if (optionValue) filter['bootcampBatches.batch'] = optionValue;
        else filter['bootcampBatches.0'] = { $exists: true };
      } else if (optionValue && optionValue !== '') {
        filter[options] = optionValue;
      } else {
        filter[options] = { $exists: true, $nin: [null, ''] };
      }
    }
    // Free-text search across the same fields the pool searched client-side.
    if (q && String(q).trim()) {
      const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchOr = ['fullName', 'email', 'phone', 'location', 'roleCode', 'employmentType', 'source', 'skills']
        .map((f) => ({ [f]: rx }));
      filter.$and = [...(filter.$and || []), { $or: searchOr }];
    }

    // Select-all support: just the ids of every match.
    if (idsOnly) {
      const ids = await Candidate.find(filter, '_id').lean();
      return res.status(200).json({ success: true, count: ids.length, data: ids.map((c) => c._id) });
    }

    // Optional paging (the pool uses it). Without `page`, the full list is returned
    // exactly as before for the other screens.
    const pageNum = Math.max(1, parseInt(page, 10) || 0);
    if (page) {
      const pageSize = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
      const [total, rows] = await Promise.all([
        Candidate.countDocuments(filter),
        Candidate.find(filter, '-resumeData -resumeText').sort({ createdAt: -1 }).skip((pageNum - 1) * pageSize).limit(pageSize).lean()
      ]);
      rows.forEach((c) => {
        const forced = registry.resolveByPrefix(c.roleCode);
        if (forced) c.employmentType = forced;
      });
      return res.status(200).json({ success: true, count: rows.length, total, page: pageNum, pageSize, data: rows });
    }
    // lean + dropping the raw resume bytes/text: this returns the whole pool in one
    // response, and hydrating thousands of full documents OOM-crashed the server.
    // Lean skips the schema's post-init prefix rule, so re-apply it here to keep the
    // same F/M employment-type behaviour.
    const candidates = await Candidate.find(filter, '-resumeData -resumeText').sort({ createdAt: -1 }).lean();
    candidates.forEach((c) => {
      const forced = registry.resolveByPrefix(c.roleCode);
      if (forced) c.employmentType = forced;
    });
    return res.status(200).json({ success: true, count: candidates.length, data: candidates });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while fetching candidates.' });
  }
};

// GET /api/candidates/sources — distinct source values for the filter dropdown.
exports.getCandidateSources = async (req, res) => {
  try {
    const sources = (await Candidate.distinct('source')).filter(Boolean).sort();
    return res.status(200).json({ success: true, data: sources });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while fetching sources.' });
  }
};

// GET /api/candidates/resume-search?terms=react,node — Skill Search's "Resume text" source.
// The candidate list leaves resumeText out (it is large), so the page asks here instead: for each term,
// the ids of candidates whose stored resume text contains it (case-insensitive, plain text not a regex).
// Whole-word by default ("java" does not match "javascript"); `&match=contains` is the loose substring search
// (see utils/termMatch.js). `coverage` says how many candidates have resume text stored at all; a resume is only searchable once
// it has been uploaded/parsed or read by the Resume Analyzer.
exports.searchResumeText = async (req, res) => {
  try {
    const terms = [...new Set(String(req.query.terms || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))]
      .slice(0, 10)
      .map((t) => t.slice(0, 60));
    const wholeWord = req.query.match !== 'contains';
    const hasText = { resumeText: { $exists: true, $ne: '' } };
    const [total, withResume, ...hits] = await Promise.all([
      Candidate.estimatedDocumentCount(),
      Candidate.countDocuments(hasText),
      ...terms.map((t) => Candidate.find({ resumeText: { $regex: buildTermRegex(t, wholeWord), $options: 'i' } }, '_id').lean())
    ]);
    const data = {};
    terms.forEach((t, i) => { data[t] = hits[i].map((c) => String(c._id)); });
    return res.status(200).json({ success: true, data, coverage: { withResume, total } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while searching resumes.' });
  }
};

// GET /api/candidates/bootcamp-batches — batch labels with candidate counts, in batch order.
exports.getBootcampBatches = async (req, res) => {
  try {
    const rows = await Candidate.aggregate([
      { $unwind: '$bootcampBatches' },
      { $group: { _id: '$bootcampBatches.batch', count: { $sum: 1 } } }
    ]);
    // Labels look like "B_12_08/09": order by the batch number, not alphabetically;
    // names without a number go last.
    const num = (b) => { const n = parseInt(String(b).replace(/^B_/, ''), 10); return Number.isNaN(n) ? 9999 : n; };
    const data = rows.map((r) => ({ batch: r._id, count: r.count })).sort((a, b) => num(a.batch) - num(b.batch));
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while fetching bootcamp batches.' });
  }
};

const BATCH_JOINED_VALUES = ['Joined', 'Not joined'];
const BATCH_MAX_PEOPLE = 500;
const cleanBatchLabel = (b) => String(b || '').trim().replace(/\s+/g, ' ');

// POST /api/candidates/bootcamp-batches/assign
// body: { batch, joined?, note?, candidateIds?: [id], candidates?: [{ fullName, email, phone? }] }
// Puts people in a bootcamp batch. A batch that doesn't exist yet is created by this call (a batch
// is just a label on its candidates). candidateIds = people already in the ATS; candidates = people
// by email — an email already in the ATS is just tagged, otherwise a new candidate is created
// (role CODING, Freelance, source "Bootcamp"). Someone already in the batch only gets Joined / note updated.
exports.assignBootcampBatch = async (req, res) => {
  try {
    const { joined, note, candidateIds = [], candidates = [] } = req.body;
    const batch = cleanBatchLabel(req.body.batch);
    if (!batch) return res.status(400).json({ success: false, message: 'Batch name is required.' });
    if (batch.length > 40) return res.status(400).json({ success: false, message: 'Batch name must be 40 characters or fewer.' });
    if (joined && !BATCH_JOINED_VALUES.includes(joined)) {
      return res.status(400).json({ success: false, message: 'Joined status must be "Joined" or "Not joined".' });
    }
    if (!Array.isArray(candidateIds) || !Array.isArray(candidates) || candidateIds.length + candidates.length === 0) {
      return res.status(400).json({ success: false, message: 'Select candidates or enter at least one new candidate.' });
    }
    if (candidateIds.length + candidates.length > BATCH_MAX_PEOPLE) {
      return res.status(400).json({ success: false, message: `Add at most ${BATCH_MAX_PEOPLE} people at a time.` });
    }
    const noteText = String(note || '').trim();

    const skipped = [];
    // People entered by email: split into existing (tag) and new (create).
    const byEmail = new Map();
    candidates.forEach((c) => {
      const email = String(c && c.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { skipped.push({ who: (c && (c.fullName || c.email)) || '(blank)', reason: 'Invalid email' }); return; }
      if (!byEmail.has(email)) byEmail.set(email, { fullName: String(c.fullName || '').trim().replace(/\s+/g, ' '), phone: String(c.phone || '').trim() });
    });
    const emailDocs = byEmail.size
      ? await Candidate.find({ email: { $in: [...byEmail.keys()] } }, { bootcampBatches: 1, email: 1 }).lean()
      : [];
    const existingEmails = new Set(emailDocs.map((d) => d.email));
    const idDocs = candidateIds.length
      ? await Candidate.find({ _id: { $in: candidateIds } }, { bootcampBatches: 1 }).lean()
      : [];

    let added = 0;
    let updated = 0;
    const ops = [];
    [...idDocs, ...emailDocs].forEach((d) => {
      const existing = (d.bootcampBatches || []).find((b) => b.batch === batch);
      if (existing) {
        const set = {};
        if (joined) set['bootcampBatches.$[b].joined'] = joined;
        if (noteText) set['bootcampBatches.$[b].note'] = noteText;
        updated += 1;
        if (Object.keys(set).length) ops.push({ updateOne: { filter: { _id: d._id }, update: { $set: set }, arrayFilters: [{ 'b.batch': batch }] } });
      } else {
        added += 1;
        ops.push({ updateOne: { filter: { _id: d._id }, update: { $push: { bootcampBatches: { batch, joined: joined || null, note: noteText } } } } });
      }
    });
    if (ops.length) await Candidate.bulkWrite(ops);

    // Brand-new people.
    const fresh = [...byEmail.entries()].filter(([email]) => !existingEmails.has(email)).map(([email, p]) => ({
      fullName: p.fullName || email.split('@')[0],
      email,
      phone: p.phone || 'N/A',
      location: '',
      roleCode: 'CODING',
      employmentType: 'Freelance',
      yearsOfExperience: 0,
      source: 'Bootcamp',
      generalRemarks: 'Added to a bootcamp batch from the ATS.',
      bootcampBatches: [{ batch, joined: joined || null, note: noteText }]
    }));
    const valid = fresh.filter((d) => {
      const err = new Candidate(d).validateSync();
      if (err) skipped.push({ who: d.email, reason: Object.values(err.errors).map((e) => e.message).join('; ') });
      return !err;
    });
    if (valid.length) await Candidate.insertMany(valid);

    clearResponseCache(); // bulkWrite has no model hook
    const missing = candidateIds.length - idDocs.length;
    if (missing > 0) skipped.push({ who: `${missing} selected candidate(s)`, reason: 'Not found' });
    return res.status(200).json({
      success: true,
      message: `${batch}: ${added + valid.length} added (${valid.length} new candidate${valid.length === 1 ? '' : 's'}), ${updated} already in the batch.`,
      data: { batch, added: added + valid.length, created: valid.length, alreadyInBatch: updated, skipped }
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while adding to the batch.' });
  }
};

// POST /api/candidates/bootcamp-batches/remove  body: { batch, candidateIds }
// Takes people out of one batch; the candidates themselves are untouched.
exports.removeFromBootcampBatch = async (req, res) => {
  try {
    const batch = cleanBatchLabel(req.body.batch);
    const { candidateIds } = req.body;
    if (!batch || !Array.isArray(candidateIds) || candidateIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Batch and at least one candidate are required.' });
    }
    const result = await Candidate.updateMany(
      { _id: { $in: candidateIds }, 'bootcampBatches.batch': batch },
      { $pull: { bootcampBatches: { batch } } }
    );
    return res.status(200).json({ success: true, message: `Removed ${result.modifiedCount} from ${batch}.`, data: { removed: result.modifiedCount } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while removing from the batch.' });
  }
};

// POST /api/candidates/:id/score
// POST /api/candidates/:id/score
// skillScore/experienceScore drive the suitability formula and pipeline `status`
// (unchanged). assessmentStatus is a SEPARATE field per SRD 3.8 — it tracks how
// the assessment itself is going (Not started/In progress/Selected/Not selected),
// independent of where the candidate sits in the overall hiring pipeline.
exports.scoreCandidate = async (req, res) => {
  try {
    const { skillScore, experienceScore, assessmentRemarks, assessmentStatus, status, changedBy } = req.body;
    if (skillScore == null || experienceScore == null) {
      return res.status(400).json({ success: false, message: 'skillScore and experienceScore are required (0-10).' });
    }
    if (skillScore < 0 || skillScore > 10 || experienceScore < 0 || experienceScore > 10) {
      return res.status(400).json({ success: false, message: 'Scores must be between 0 and 10.' });
    }
    const suitabilityRating = Number(((skillScore * 0.6) + (experienceScore * 0.4)).toFixed(1));
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found.' });

    const nextStatus = status || (candidate.status === 'Naukri Response' ? 'Information Form Response' : candidate.status);
    const nextAssessmentStatus = assessmentStatus || candidate.assessmentStatus;
    const changes = { status: nextStatus, assessmentStatus: nextAssessmentStatus };
    if (assessmentRemarks) changes.assessmentRemarks = assessmentRemarks;
    const newHistoryEntries = buildHistoryEntries(candidate, changes, changedBy);

    candidate.score = { skillScore, experienceScore, suitabilityRating, scoredAt: new Date() };
    if (assessmentRemarks) candidate.assessmentRemarks = assessmentRemarks;
    candidate.status = nextStatus;
    candidate.assessmentStatus = nextAssessmentStatus;
    candidate.history.push(...newHistoryEntries);
    candidate.updatedAt = new Date();
    await candidate.save();
    return res.status(200).json({ success: true, message: 'Candidate scored successfully.', data: candidate });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while scoring candidate.' });
  }
};

// PATCH /api/candidates/:id
// Generic field update (role reassignment, general remarks, manual status change,
// Slack channel tag, etc.) — separate from scoreCandidate since not every edit
// involves re-scoring. Every changed tracked field is logged to candidate.history.
//
// The FREELANCE CODING columns are enum-restricted but optional, and the UI
// represents "not chosen" with an empty option value. Empty strings are
// normalised to null before assignment so validation passes and the UI shows
// the "—" placeholder again.
const FREELANCE_NULLABLE_FIELDS = [
  'screeningInterview', 'calendlyLinkSent', 'calendlyLinkStatus', 'ndaIca',
  'slackStatus', 'bootcampAttempts', 'bootcampStatus', 'onboarding',
  'project', 'projectStatus', 'bootcampOrientation', 'orientationInterest'
];

const MEDICAL_NULLABLE_FIELDS = [
  'resumeAnalyzerStatus', 'medicalAssessments', 'medicalAssessmentsSubmission',
  'medicalAssessmentsSubmissionNote', 'medicalSubmissionsEvaluation',
  'medicalOnboarding', 'medicalSlack', 'project', 'projectStatus'
];

exports.updateCandidate = async (req, res) => {
  try {
    const { changedBy, ...changes } = req.body;
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found.' });

    // An F-prefixed role code is always Freelance.
    if (changes.roleCode && changes.roleCode.toUpperCase().trim().startsWith('F')) {
      changes.employmentType = 'Freelance';
    }
    // An M-prefixed role code is always Medical Hiring.
    if (changes.roleCode && changes.roleCode.toUpperCase().trim().startsWith('M')) {
      changes.employmentType = 'Medical Hiring';
    }

    const newHistoryEntries = buildHistoryEntries(candidate, changes, changedBy);
    for (const [key, value] of Object.entries(changes)) {
      if (key === 'status' && value === 'Naukri Response') {
        changes[key] = 'Information Form Response';
      }
      if (key === 'cvScreening' && value === '') {
        changes[key] = 'Not Set';
      }
      if (FREELANCE_NULLABLE_FIELDS.includes(key) || MEDICAL_NULLABLE_FIELDS.includes(key)) {
        // '' means "clear it back to unset" from the dropdown's "—" option.
        candidate[key] = value ? value : null;
        continue;
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const existing = candidate[key];
        if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
          candidate[key] = { ...existing, ...value };
        } else {
          candidate[key] = { ...value };
        }
      } else {
        candidate[key] = value;
      }
    }
    candidate.history.push(...newHistoryEntries);
    candidate.updatedAt = new Date();
    await candidate.save();

    return res.status(200).json({ success: true, message: 'Candidate updated.', data: candidate });
  } catch (err) {
    if (err.name === 'ValidationError') {
      const reasons = Object.values(err.errors || {}).map((e) => `${e.path}: ${e.message}`).join(' | ');
      console.error('Candidate update validation failed:', reasons);
      return res.status(400).json({ success: false, message: `Invalid value — ${reasons}` });
    }
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while updating candidate.' });
  }
};
// DELETE /api/candidates/:id
// Permanently removes a candidate record. Frontend confirms with the recruiter
// before calling this — there's no soft-delete/undo, so this is a hard delete.
exports.deleteCandidate = async (req, res) => {
  try {
    const candidate = await Candidate.findByIdAndDelete(req.params.id);
    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found.' });
    return res.status(200).json({ success: true, message: `${candidate.fullName} removed from the candidate pool.` });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while deleting candidate.' });
  }
};

// POST /api/candidates/:id/calendly-status
// Best-effort Calendly check for FREELANCE CODING candidates. Always resolves;
// when Calendly isn't configured (or the API fails) it reports that instead of
// erroring so the recruiter can keep using the manual dropdown.
exports.checkCalendlyStatus = async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found.' });

    const { checkCalendlyStatus } = require('../services/calendlyService');
    const result = await checkCalendlyStatus(candidate.email);

    if (result.available && result.status && result.status !== candidate.calendlyLinkStatus) {
      candidate.calendlyLinkStatus = result.status;
      candidate.updatedAt = new Date();
      await candidate.save();
      return res.status(200).json({ success: true, message: `Calendly status updated to ${result.status}.`, data: candidate });
    }

    return res.status(200).json({
      success: true,
      message: result.available
        ? `Calendly status is already ${result.status}.`
        : result.reason,
      data: candidate,
      calendly: result
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while checking Calendly status.' });
  }
};

// GET /api/candidates/status-updates?since=<ISO>
// Only the four outreach status fields of candidates changed after `since`, so the Outreach page can stay
// current (emails just sent, Calendly bookings) without re-downloading the whole candidate list.
exports.getStatusUpdates = async (req, res) => {
  try {
    const since = new Date(req.query.since);
    if (Number.isNaN(since.getTime())) {
      return res.status(400).json({ success: false, message: 'since must be an ISO date.' });
    }
    const serverTime = new Date().toISOString();
    const data = await Candidate.find(
      { updatedAt: { $gt: since } },
      'calendlyLinkSent calendlyLinkSentAt calendlyLinkStatus ndaIca slackStatus updatedAt'
    ).sort({ updatedAt: 1 }).limit(2000).lean();
    return res.status(200).json({ success: true, count: data.length, serverTime, data });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while fetching status updates.' });
  }
};

exports.getResume = async (req, res) => {
  try {
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate || !candidate.resumeData) {
      return res.status(404).json({ success: false, message: 'Resume not found.' });
    }
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${candidate.fullName.replace(/[^a-z0-9_-]/gi, '_')}_Resume.pdf"`,
      'Content-Length': candidate.resumeData.length
    });
    res.send(candidate.resumeData);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while fetching resume.' });
  }
};
// POST /api/candidates/:id/interview-stage
// Records the outcome of the candidate's NEXT stage (determined by the role's
// interviewStages list and how many stages this candidate has already completed).
// Per SRD 3.9: stages/scorecards are internal-only; after each stage, the
// candidate is auto-emailed a status update with a short feedback summary —
// never the scorecard itself. Email is best-effort and never blocks saving.
exports.recordInterviewStage = async (req, res) => {
  try {
    const { interviewer, rating, feedback, changedBy } = req.body;
    const candidate = await Candidate.findById(req.params.id);
    if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found.' });

    const Role = require('../models/Role');
    const role = await Role.findOne({ code: candidate.roleCode });
    const stages = role ? role.interviewStages : ['Recruiter Screen', 'Technical', 'Hiring Manager'];

    const completedCount = candidate.interviewProgress.length;
    if (completedCount >= stages.length) {
      return res.status(400).json({ success: false, message: 'All interview stages already completed for this role.' });
    }
    const stageName = stages[completedCount];

    candidate.interviewProgress.push({
      stageName,
      interviewer: interviewer || '',
      rating: rating != null ? Number(rating) : undefined,
      feedback: feedback || '',
      completedAt: new Date()
    });
    candidate.history.push({
      field: 'interviewStage',
      oldValue: '',
      newValue: stageName,
      changedBy: changedBy || 'Recruiter',
      changedAt: new Date()
    });
    candidate.updatedAt = new Date();
    await candidate.save();

    // Best-effort candidate notification — never blocks the save above.
    let emailResult = { sent: false, reason: 'Email not attempted.' };
    try {
      const { sendOutreachEmails } = require('../services/emailService');
      const results = await sendOutreachEmails(
        [{ email: candidate.email, vars: { candidateName: candidate.fullName, roleTitle: role ? role.title : candidate.roleCode, roleCode: candidate.roleCode } }],
        `Update on your application — {{roleTitle}}`,
        `Hi {{candidateName}},\n\nThanks for completing the "${stageName}" stage for {{roleTitle}} ({{roleCode}}). ${feedback ? `Quick note from the interviewer: ${feedback}` : 'Our team will follow up on next steps soon.'}\n\nBest regards,\nBizTech Analytics Talent Team`
      );
      emailResult = results[0] || emailResult;
    } catch (err) {
      emailResult = { sent: false, reason: err.message };
    }

    return res.status(200).json({
      success: true,
      message: `Recorded "${stageName}" stage.${emailResult.sent ? ' Candidate notified by email.' : ''}`,
      data: candidate,
      email: emailResult
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while recording interview stage.' });
  }
};

// POST /api/candidates/bulk-upload-resumes
// Multipart form with:
// - `resumes`: multiple PDF files
// - `roleCode`: string
// Parses each PDF and creates Candidate records in MongoDB.
exports.bulkUploadResumes = async (req, res) => {
  try {
    const { roleCode } = req.body;
    const files = req.files || [];

    if (!roleCode || !files.length) {
      return res.status(400).json({ success: false, message: 'roleCode and at least one resume PDF are required.' });
    }

    const role = await Role.findOne({ code: roleCode.toUpperCase().trim() });
    if (!role) {
      return res.status(404).json({ success: false, message: `Role code "${roleCode}" not found.` });
    }

    const results = {
      insertedCount: 0,
      skippedCount: 0,
      errors: []
    };

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const rowNum = i + 1;

      try {
        const parsedData = await parseResumeText(file.buffer);
        
        // The PDF's own name first; if it gives none, the file name ("Praful Gupta - CV.pdf").
        const fullName = parsedData.fullName || nameFromFileName(file.originalname);
        const email = parsedData.email;
        const phone = parsedData.phone;
        const skills = parsedData.skills;

        if (!fullName || !email) {
          results.skippedCount++;
          const missing = !fullName && !email ? 'name or email' : !email ? 'an email address' : 'a name';
          results.errors.push({ row: rowNum, fileName: file.originalname, reason: `Could not find ${missing} in the resume${parsedData.resumeText && parsedData.resumeText.trim().length > 50 ? '' : ' (no readable text: it may be a scanned image)'}.` });
          continue;
        }

        const existing = await Candidate.findOne({ email: email.toLowerCase().trim() });
        if (existing) {
          results.skippedCount++;
          results.errors.push({ row: rowNum, fileName: file.originalname, reason: `Duplicate email "${email}" — already exists.` });
          continue;
        }

        const candidate = await Candidate.create({
          fullName,
          email: email.toLowerCase().trim(),
          // phone is required on the schema; a resume with no readable number is stored as N/A (same as the sheet imports)
          phone: phone || 'N/A',
          location: parsedData.location || '',
          roleCode: roleCode.toUpperCase().trim(),
          employmentType: roleCode.toUpperCase().trim().startsWith('F')
            ? 'Freelance'
            : (role.empType || parsedData.employmentType || 'Full-Time'),
          yearsOfExperience: parsedData.yearsOfExperience || 0,
          ctcCurrent: parsedData.ctcCurrent || 0,
          ctcExpected: parsedData.ctcExpected || 0,
          noticePeriod: parsedData.noticePeriod || '',
          skills,
          resumeData: file.buffer,
          resumeText: parsedData.resumeText || '',
           status: 'Information Form Response',
          source: 'Resume Upload'
        });
        candidate.resumeUrl = `/api/candidates/${candidate._id}/resume`;
        await candidate.save();

        results.insertedCount++;
      } catch (err) {
        results.skippedCount++;
        results.errors.push({ row: rowNum, fileName: file.originalname, reason: err.message });
      }
    }

    return res.status(200).json({ success: true, ...results });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error while bulk uploading resumes.' });
  }
};