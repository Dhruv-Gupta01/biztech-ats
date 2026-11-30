const { parse } = require('csv-parse/sync');
const Candidate = require('../models/Candidate');
const Role = require('../models/Role');
const registry = require('../utils/employmentRegistry');
const VALID_STATUSES = [
  'Information Form Response',
  'Interview 1',
  'Interview 1 Shortlisted',
  'Interview 2',
  'Interview 2 Shortlisted',
  'Assessment 1',
  'Assessment 1 Shortlisted',
  'Assessment 1 Passed',
  'Assessment 2',
  'Assessment 2 Shortlisted',
  'Assessment 2 Passed',
  'Final Round Shortlisted',
  'Selected',
  'Rejected',
  'Not Appeared',
  'Rescheduled',
  'Refered for other position',
  'Not interested'
];

const HEADER_MAP = {
  'Full Name': 'fullName',
  'Name': 'fullName',
  'Email': 'email',
  'Email Address': 'email',
  'Email ID': 'email',
  'E-mail': 'email',
  'Phone': 'phone',
  'Phone Number': 'phone',
  'Contact': 'phone',
  'Mobile': 'phone',
  'Contact Number': 'phone',
  'Location': 'location',
  'Current Location': 'location',
  'Current City / Location': 'location',
  'Role Code': 'roleCode',
  'Role': 'roleCode',
  'Employment Type': 'employmentType',
  'Type': 'employmentType',
  'Years of Experience': 'yearsOfExperience',
  'Experience': 'yearsOfExperience',
  'Total Years of Professional Software Development Experience': 'yearsOfExperience',
  'Notice Period': 'noticePeriod',
  'Current CTC': 'ctcCurrent',
  'Expected CTC': 'ctcExpected',
  'Skills': 'skills',
  'Which programming languages do you have professional production experience in?': 'skills',
  'Strongest Programming Language': 'skills',
  'Resume link': 'resumeUrl',
  'Resume Link': 'resumeUrl',
  'Please upload your CV': 'resumeUrl',
  'Updated Resume': 'resumeUrl',
  'CV': 'resumeUrl',
  'Status': 'status',
  'Source': 'source',
  'Where did you learn about this opportunity?': 'source',
  'Video Link': 'videoUrl',
  'Video': 'videoUrl',
  // Free-text form answers: kept together in generalRemarks (see buildFormRemarks)
  'Tell us about your experience so far': 'answerExperience',
  'Have you worked before or done any internships?': 'answerWorkedBefore',
  'Which internship(s) or job(s) have you done?': 'answerInternships',
  // Coding-platform form (e.g. "AI Evaluator (Freelance) - Leetcode or similar Exp")
  'Do you have experience with LeetCode or any similar platform / DSA course / coding rank?': 'answerLeetcode',
  'Which platform(s) / course have you used?': 'answerPlatforms',
  'How long have you been practising?': 'answerPracticeDuration',
  'Your rank / rating / problems solved / badge / certificate': 'answerRank',
  'Profile link or certificate link': 'answerProfileLink',
  'Can you give 4-6 hours per day?': 'answerHoursPerDay',
  'Designation': 'designation',
  'Current Designation': 'designation',
  'Company': 'company',
  'Current Company': 'company',
  'Education': 'education',
  'Qualification': 'education',
  'Highest Qualification (completed or pursuing)': 'education'
};

// Header matching ignores case and extra spaces, so "Email ID", "email id" and "EMAIL ID " all map to email.
const HEADER_LOOKUP = Object.fromEntries(Object.entries(HEADER_MAP).map(([k, v]) => [k.toLowerCase(), v]));

const isLink = (v) => /^https?:\/\/\S+$/i.test(String(v || '').trim());
// Any column whose header names a resume or CV is the resume link, whatever the sheet calls it:
// "Updated Resume", "Resume (PDF)", "Upload your CV", "Curriculum Vitae", ...
const RESUME_HEADER = /\b(resume|résumé|cv|curriculum vitae)\b/i;

function normalizeHeaders(records) {
  return records.map(row => {
    const normalized = {};
    for (const [key, value] of Object.entries(row)) {
      const trimmedKey = key.trim();
      let mappedKey = HEADER_MAP[trimmedKey] || HEADER_LOOKUP[trimmedKey.toLowerCase().replace(/\s+/g, ' ')] || trimmedKey;
      // A form question that asks for a video ("Please record a 1-2 minute video ...") is the video link.
      if (mappedKey === trimmedKey && /video/i.test(trimmedKey)) mappedKey = 'videoUrl';
      else if (mappedKey === trimmedKey && RESUME_HEADER.test(trimmedKey)) mappedKey = 'resumeUrl';
      // Several columns can name the resume; a link is never replaced by a blank or a yes/no answer.
      if (mappedKey === 'resumeUrl' && isLink(normalized.resumeUrl) && !isLink(value)) continue;
      normalized[mappedKey] = value;
    }
    return normalized;
  });
}

// Experience can arrive as a plain number or a form answer such as "3-5 years" / "10+ years";
// a range counts as its lower bound. Returns '' when blank so the required check still fires.
function parseYears(raw) {
  const str = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!str) return '';
  const m = str.match(/\d+(\.\d+)?/);
  return m ? Number(m[0]) : 0;
}

// Some forms (e.g. an internship interest form) never ask for years of experience. When the file has no
// experience column at all, every row counts as 0 years instead of being rejected for a field that doesn't
// exist; a file that HAS the column still rejects rows where it is blank.
function hasExperienceColumn(records) {
  return records.some((r) => Object.prototype.hasOwnProperty.call(r, 'yearsOfExperience'));
}

// Form-sheet exports can shift cells under the wrong header, so if the resume-link column does not
// hold a link, fall back to the first DOCUMENT link found anywhere in the row (see isDocumentLink).
// A link that points at a document (Drive / Docs / Dropbox / OneDrive, or a .pdf/.doc file), not a profile page.
const DOC_HOST = /(^|\.)(drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com|dropbox\.com|1drv\.ms|onedrive\.live\.com|sharepoint\.com)$/i;
function isDocumentLink(v) {
  try {
    const u = new URL(String(v || '').trim());
    return DOC_HOST.test(u.hostname) || /\.(pdf|docx?)$/i.test(u.pathname);
  } catch (e) {
    return false;
  }
}

function findResumeUrl(row) {
  if (isLink(row.resumeUrl)) return row.resumeUrl.trim();
  // No resume column with a link: fall back to a document link elsewhere in the row. Profile pages
  // (LeetCode, HackerRank, GitHub, LinkedIn, portfolios) are never a resume, and neither is the intro
  // video or a link given as a form answer - better blank than a resume the analyzer cannot read.
  const hit = Object.entries(row).filter(([k]) => k !== 'videoUrl' && !k.startsWith('answer')).map(([, v]) => v).find(isDocumentLink);
  return hit ? hit.trim() : '';
}

function findVideoUrl(row) {
  return /^https?:\/\/\S+$/i.test(String(row.videoUrl || '').trim()) ? row.videoUrl.trim() : '';
}

// The form's free-text answers, labelled and joined, for the candidate's General Remarks (blank answers skipped).
function buildFormRemarks(row) {
  return [
    ['Experience so far', row.answerExperience],
    ['Worked before / internships', row.answerWorkedBefore],
    ['Internship(s) or job(s) done', row.answerInternships],
    ['LeetCode / DSA experience', row.answerLeetcode],
    ['Platform(s) / course used', row.answerPlatforms],
    ['Practising for', row.answerPracticeDuration],
    ['Rank / rating / badge', row.answerRank],
    ['Profile / certificate link', row.answerProfileLink],
    ['Can give 4-6 hours per day', row.answerHoursPerDay]
  ]
    .filter(([, v]) => String(v || '').trim())
    .map(([label, v]) => `${label}: ${String(v).trim()}`)
    .join('\n');
}

function parseCsv(text) {
  let records;
  try {
    records = parse(text, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      delimiter: ',',
      relax_column_count: true
    });
  } catch (err) {
    records = [];
  }

  const looksLikeCsv = records.length > 0 && Object.keys(records[0]).length > 1;
  if (!looksLikeCsv) {
    try {
      records = parse(text, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        delimiter: '\t',
        relax_column_count: true
      });
    } catch (err) {
      records = [];
    }
  }

  return normalizeHeaders(records);
}

// Expected CSV columns (header row required, order doesn't matter):
//   fullName, email, phone, location, roleCode, employmentType,
//   yearsOfExperience, ctcCurrent, ctcExpected, noticePeriod, skills, status, source,
//   designation, company, education
// - skills: semicolon-separated within the cell, e.g. "React;Node.js;MongoDB"
// - employmentType/status: invalid or blank values fall back to safe defaults
// - skills: also accepts comma-separated (e.g. a form's "languages" answer)
// - resumeUrl: taken from a "Resume link" column (or any link in the row); bulk-imported candidates
//   have no uploaded PDF, so the Resume Analyzer reads the Drive link instead. Blank is allowed.

// POST /api/candidates/bulk-import
exports.bulkImportCandidates = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'CSV file is required (field name "file").' });
    }

    let records;
    try {
      records = parseCsv(req.file.buffer.toString('utf-8'));
    } catch (parseErr) {
      return res.status(400).json({ success: false, message: `Could not parse CSV: ${parseErr.message}` });
    }

    if (records.length === 0) {
      return res.status(400).json({ success: false, message: 'CSV file has no data rows.' });
    }

    const results = { insertedCount: 0, skippedCount: 0, errors: [] };
    const experienceColumn = hasExperienceColumn(records);

    for (let i = 0; i < records.length; i++) {
      const row = records[i];
      const rowNum = i + 2; // +2 = header row + 1-indexing, matches the row number in a spreadsheet

      const fullName = (row.fullName || '').trim();
      const email = (row.email || '').trim().toLowerCase();
      const phone = (row.phone || '').trim();
      const roleCode = (row.roleCode || '').trim().toUpperCase();
      const yearsOfExperience = experienceColumn ? parseYears(row.yearsOfExperience) : 0;

      if (!fullName || !email || !phone || !roleCode || yearsOfExperience === undefined || yearsOfExperience === '') {
        results.skippedCount++;
        results.errors.push({ row: rowNum, reason: 'Missing required field (fullName, email, phone, roleCode, or yearsOfExperience).' });
        continue;
      }

      const existing = await Candidate.findOne({ email });
      if (existing) {
        results.skippedCount++;
        results.errors.push({ row: rowNum, reason: `Duplicate email "${email}" — already exists, row skipped.` });
        continue;
      }

      const employmentType = registry.resolveByPrefix(roleCode)
        ? registry.resolveByPrefix(roleCode)
        : (registry.isValidName(row.employmentType) ? row.employmentType : registry.getDefaultName());
      const status = VALID_STATUSES.includes(row.status) ? row.status : 'Information Form Response';
      const skills = row.skills ? row.skills.split(/[;,]/).map((s) => s.trim()).filter(Boolean) : [];

      try {
        await Candidate.create({
          fullName,
          email,
          phone,
          location: row.location || '',
          roleCode,
          employmentType,
          yearsOfExperience: Number(yearsOfExperience) || 0,
          ctcCurrent: Number(row.ctcCurrent) || 0,
          ctcExpected: Number(row.ctcExpected) || 0,
          noticePeriod: row.noticePeriod || '',
          skills,
          designation: row.designation || '',
          company: row.company || '',
          education: row.education || '',
          resumeUrl: findResumeUrl(row),
          videoUrl: findVideoUrl(row),
          generalRemarks: buildFormRemarks(row),
          status,
          source: row.source || 'CSV Import'
        });
        results.insertedCount++;
      } catch (createErr) {
        results.skippedCount++;
        results.errors.push({ row: rowNum, reason: createErr.message });
      }
    }

    return res.status(201).json({
      success: true,
      message: `Imported ${results.insertedCount} candidate(s), skipped ${results.skippedCount}.`,
      data: results
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error during CSV import.' });
  }
};

// POST /api/candidates/bulk-import-with-role
// Multipart form with:
// - `file`: CSV file
// - `roleCode`: string (applied to all rows, overrides any roleCode in CSV)
// Parses CSV and creates Candidate records in MongoDB.
exports.bulkImportWithRole = async (req, res) => {
  try {
    const { roleCode } = req.body;
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'CSV file is required (field name "file").' });
    }
    if (!roleCode) {
      return res.status(400).json({ success: false, message: 'roleCode is required.' });
    }

    const role = await Role.findOne({ code: roleCode.toUpperCase().trim() });
    if (!role) {
      return res.status(404).json({ success: false, message: `Role code "${roleCode}" not found.` });
    }

    let records;
    try {
      records = parseCsv(req.file.buffer.toString('utf-8'));
    } catch (parseErr) {
      return res.status(400).json({ success: false, message: `Could not parse CSV: ${parseErr.message}` });
    }

    if (records.length === 0) {
      return res.status(400).json({ success: false, message: 'CSV file has no data rows.' });
    }

    const results = { insertedCount: 0, skippedCount: 0, errors: [] };
    const experienceColumn = hasExperienceColumn(records);

    for (let i = 0; i < records.length; i++) {
      const row = records[i];
      const rowNum = i + 2;

      const fullName = (row.fullName || '').trim();
      const email = (row.email || '').trim().toLowerCase();
      const phone = (row.phone || '').trim();
      const yearsOfExperience = experienceColumn ? parseYears(row.yearsOfExperience) : 0;

      if (!fullName || !email || !phone || yearsOfExperience === undefined || yearsOfExperience === '') {
        results.skippedCount++;
        results.errors.push({ row: rowNum, reason: 'Missing required field (fullName, email, phone, or yearsOfExperience).' });
        continue;
      }

      const existing = await Candidate.findOne({ email });
      if (existing) {
        results.skippedCount++;
        results.errors.push({ row: rowNum, reason: `Duplicate email "${email}" — already exists, row skipped.` });
        continue;
      }

      const employmentType = registry.resolveByPrefix(roleCode.toUpperCase().trim())
        ? registry.resolveByPrefix(roleCode.toUpperCase().trim())
        : (registry.isValidName(row.employmentType) ? row.employmentType : (role.empType || registry.getDefaultName()));
      const status = VALID_STATUSES.includes(row.status) ? row.status : 'Information Form Response';
      const skills = row.skills ? row.skills.split(/[;,]/).map((s) => s.trim()).filter(Boolean) : [];

      try {
        await Candidate.create({
          fullName,
          email,
          phone,
          location: row.location || '',
          roleCode: roleCode.toUpperCase().trim(),
          employmentType,
          yearsOfExperience: Number(yearsOfExperience) || 0,
          ctcCurrent: Number(row.ctcCurrent) || 0,
          ctcExpected: Number(row.ctcExpected) || 0,
          noticePeriod: row.noticePeriod || '',
          skills,
          designation: row.designation || '',
          company: row.company || '',
          education: row.education || '',
          resumeUrl: findResumeUrl(row),
          videoUrl: findVideoUrl(row),
          generalRemarks: buildFormRemarks(row),
          status,
          source: row.source || 'CSV Import'
        });
        results.insertedCount++;
      } catch (createErr) {
        results.skippedCount++;
        results.errors.push({ row: rowNum, reason: createErr.message });
      }
    }

    return res.status(201).json({
      success: true,
      message: `Imported ${results.insertedCount} candidate(s) for role ${roleCode}, skipped ${results.skippedCount}.`,
      data: results
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Server error during CSV import with role.' });
  }
};