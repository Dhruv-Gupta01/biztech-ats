const pdfParse = require('pdf-parse');
const { SKILL_KEYWORDS } = require('../utils/skillKeywords');

// The domain ends at a lowercase TLD that is not followed by more letters, so an address run into the next
// word ("...@gmail.com9876543210LinkedIn", "...@gmail.comLinkedIn") still comes out as "...@gmail.com".
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[a-z]{2,6}(?![a-z])/;

function extractEmail(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  // Prefer the contact block at the top, then look anywhere (some resumes put contact details at the end).
  const top = lines.slice(0, 20).join('\n');
  // Last resort for an address written in capitals (NAME@GMAIL.COM), which the lowercase-TLD rule skips.
  const ANY_CASE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,6}\b/;
  const match = top.match(EMAIL_RE) || text.match(EMAIL_RE) || top.match(ANY_CASE) || text.match(ANY_CASE);
  return match ? match[0].replace(/^[._%+-]+/, '').toLowerCase() : '';
}

function extractPhone(text) {
  const match = text.match(/(\+?\d{1,3}[-.\s]?)?\(?\d{3,5}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}/);
  return match ? match[0].replace(/\s+/g, ' ').trim() : '';
}

const HEADLINE_KEYWORDS = new Set([
  'engineer','developer','manager','director','analyst','consultant','specialist',
  'lead','senior','junior','with','years','experience','looking','seeking','role',
  'position','opportunity','summary','profile','objective','about','career',
  'passionate','skilled','expert','professional','responsible','working','knowledge',
  'proficient','familiar','understanding','ability','skills','strengths','interests',
  'hobbies','objective','mission','vision','dedicated','result','oriented','detail',
  // section headings and other words a name line never contains
  'resume','curriculum','vitae','cv','education','projects','project','certifications','certification',
  'achievements','contact','technical','work','internship','internships','languages','declaration',
  'personal','details','information','academic','qualification','qualifications','training','student',
  'university','college','institute','school','bachelor','master','technology','science','software',
  'data','web','full','stack','intern','india','email','phone','mobile','address','linkedin','github'
]);

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s'.-])([a-z])/g, (m, p, c) => p + c.toUpperCase());

// Turns one top-of-resume line into a name, or '' when it does not look like one. Handles names in ALL CAPS
// ("PRAFUL GUPTA"), a name followed by contact details on the same line ("Asha Rao | +91 ... | asha@x.com",
// "RAHUL KUMAR+91-98..."), an initial ("A. Kumar") and names written together ("RahulSharma").
function nameFromLine(line, isFirstLine) {
  let s = String(line || '')
    .split(/\s[|•·–—]\s|[|•·]|\s{3,}|https?:\/\/|www\.|\+?\d{2,}|[\w.+-]+@/)[0]
    .replace(/^(name|full name)\s*[:\-]\s*/i, '')
    .replace(/[,:;()[\]_]+$/, '')
    .trim();
  if (!s || /[@\d]/.test(s) || !/^[A-Za-z.\s'-]+$/.test(s)) return '';
  let words = s.split(/\s+/).filter(Boolean);
  // "RahulSharma" -> "Rahul Sharma"
  if (words.length === 1 && /^[A-Z][a-z]+[A-Z][a-z]+$/.test(words[0])) words = words[0].split(/(?=[A-Z])/);
  if (words.length > 4) return '';
  if (words.some((w) => HEADLINE_KEYWORDS.has(w.toLowerCase().replace(/[.'-]/g, '')))) return '';
  const letters = words.join('').replace(/[^A-Za-z]/g, '');
  if (letters.length < 3) return '';
  // A single word is only trusted when it is the whole first line ("Date 2023 - 2024" is not a name "Date").
  if (words.length === 1 && (!isFirstLine || words[0] !== String(line).trim())) return '';
  // A sentence ending in a full stop is not a name (an initial such as "A." is fine).
  if (/[a-z]{3,}\.$/i.test(words[words.length - 1])) return '';
  const joined = words.join(' ');
  return joined === joined.toUpperCase() || joined === joined.toLowerCase() ? titleCase(joined) : joined;
}

function extractName(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const name = nameFromLine(lines[i], i === 0);
    if (name) return name;
  }
  return '';
}

// "Praful Gupta - CV.pdf", "Resume_Asha_Rao (1).pdf" -> a name, for when the PDF itself gives none.
function nameFromFileName(fileName) {
  const base = String(fileName || '').replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_+]+/g, ' ')
    .replace(/\(\d+\)|\d+/g, ' ')
    .replace(/\b(cv|resume|résumé|curriculum|vitae|updated|final|latest|new|copy|of|profile)\b/gi, ' ')
    .replace(/\s[-–—]\s|\s[-–—]$|^[-–—]\s/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = base.split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 4 || !/^[A-Za-z.' -]+$/.test(base)) return '';
  return base === base.toUpperCase() || base === base.toLowerCase() ? titleCase(base) : base;
}

function extractSkills(text) {
  const lower = text.toLowerCase();
  return SKILL_KEYWORDS.filter((skill) => lower.includes(skill.toLowerCase()));
}

function extractLocation(text) {
  const locationPatterns = [
    /(?:Location|Address|Based in|City)[ \t:]+([A-Za-z \t,]+)/i,
  ];
  
  for (const pattern of locationPatterns) {
    const match = text.match(pattern);
    if (match) {
      return match[1].replace(/\s+/g, ' ').trim();
    }
  }

  const topLines = text.split('\n').slice(0, 25).join('\n');
  const cityPattern = /(?:Bangalore|Bengaluru|Mumbai|Delhi|Pune|Hyderabad|Chennai|Kolkata|Gurgaon|Gurugram|Noida|Indore|Ahmedabad|Jaipur|Kochi|Coimbatore|Vijayawada|Visakhapatnam|New Delhi|NCR|India)/i;
  const cityMatch = topLines.match(cityPattern);
  if (cityMatch) {
    return cityMatch[0].trim();
  }
  return '';
}

function extractYearsOfExperience(text) {
  const lower = text.toLowerCase();
  
  // Pattern 1: Explicit experience mentions
  const explicitPatterns = [
    /(?:total experience|years of experience|experience)[\s:]+(\d+\.?\d*)\s*(?:years?|yrs?|y)/i,
    /(\d+\.?\d*)\s*(?:years?|yrs?|y)\s*(?:of\s*)?(?:experience|exp)/i,
    /(?:experience|exp)[\s:]+(\d+\.?\d*)\s*(?:years?|yrs?|y)/i
  ];
  
  for (const pattern of explicitPatterns) {
    const match = text.match(pattern);
    if (match) {
      const years = parseFloat(match[1]);
      if (!isNaN(years) && years >= 0 && years <= 50) return years;
    }
  }
  
  // Pattern 2: Date range like "2018 - Present" or "2018 to Present"
  const dateRangePatterns = [
    /(?:20\d{2})\s*(?:-|to|–)\s*(?:present|current|20\d{2})/gi,
    /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[\s.]*(?:20\d{2})\s*(?:-|to|–)\s*(?:present|current|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[\s.]*(?:20\d{2}))/gi
  ];
  
  let maxYears = 0;
  for (const pattern of dateRangePatterns) {
    const matches = text.match(pattern);
    if (matches) {
      for (const match of matches) {
        const yearMatch = match.match(/(20\d{2})/);
        if (yearMatch) {
          const startYear = parseInt(yearMatch[0]);
          const currentYear = new Date().getFullYear();
          const years = currentYear - startYear;
          if (years > maxYears && years <= 50) maxYears = years;
        }
      }
    }
  }
  
  if (maxYears > 0) return maxYears;
  
  // Pattern 3: Look for "X+ years" or "X yrs" anywhere in text
  const plusPattern = /(\d+\.?\d*)\s*\+?\s*(?:years?|yrs?|y)\b/gi;
  const plusMatch = text.match(plusPattern);
  if (plusMatch) {
    const years = parseFloat(plusMatch[0].match(/(\d+\.?\d*)/)[1]);
    if (!isNaN(years) && years >= 0 && years <= 50) return years;
  }
  
  return 0;
}

function extractCurrentCTC(text) {
  const patterns = [
    /(?:Current CTC|Current Salary|CTC)[\s:]+(?:₹\s*)?([\d,]+(?:\.\d+)?)/i,
    /(?:₹[ \t]*)?\b(\d{1,3}(?:\.\d+)?)[ \t]*(?:lakhs?|lacs?|lpa|l|per annum|pa|p\.a\.)(?![A-Za-z])/i
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const raw = match[1].replace(/,/g, '');
      const ctc = parseFloat(raw);
      if (!isNaN(ctc)) return ctc >= 100000 ? ctc : ctc * 100000;
    }
  }
  return 0;
}

function extractExpectedCTC(text) {
  const patterns = [
    /(?:Expected CTC|Expected Salary|Expected)[\s:]+(?:₹\s*)?([\d,]+(?:\.\d+)?)/i
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      const raw = match[1].replace(/,/g, '');
      const ctc = parseFloat(raw);
      if (!isNaN(ctc)) return ctc >= 100000 ? ctc : ctc * 100000;
    }
  }
  return 0;
}

function extractNoticePeriod(text) {
  const patterns = [
    /(?:Notice Period|Notice)[\s:]+(.+?)(?:\n|$)/i
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return match[1].trim().substring(0, 50);
    }
  }
  return '';
}

function extractEmploymentType(text) {
  const lower = text.toLowerCase();
  if (lower.includes('full-time') || lower.includes('full time') || lower.includes('permanent')) return 'Full-Time';
  if (lower.includes('part-time') || lower.includes('part time')) return 'Part-Time';
  if (lower.includes('contract') || lower.includes('contractual')) return 'Contract';
  if (lower.includes('intern') || lower.includes('internship')) return 'Internship';
  return 'Full-Time';
}

function extractDesignation(text) {
  const patterns = [
    /(?:Current Designation|Designation|Role|Position|Current Role|Current Position)[\s:]+(.+?)(?:\n|$)/i
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return match[1].trim().substring(0, 100);
    }
  }
  return '';
}

function extractCompany(text) {
  const patterns = [
    /(?:Current Company|Company|Employer|Organization)[\s:]+(.+?)(?:\n|$)/i
  ];
  
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return match[1].trim().substring(0, 100);
    }
  }
  return '';
}

function extractEducation(text) {
  const educationKeywords = ['B.Tech', 'B.E', 'M.Tech', 'M.E', 'MBA', 'B.Sc', 'M.Sc', 'BCA', 'MCA', 'B.Com', 'M.Com', 'PhD', 'Doctorate', 'Bachelor', 'Master', 'Diploma', 'Degree'];
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const education = [];
  
  for (const line of lines) {
    for (const keyword of educationKeywords) {
      if (line.includes(keyword)) {
        education.push(line);
        break;
      }
    }
  }
  
  return education.slice(0, 3).join('; ');
}

async function parseResumeText(buffer) {
  const parsed = await pdfParse(buffer);
  const text = parsed.text || '';
  
  return {
    fullName: extractName(text),
    email: extractEmail(text),
    phone: extractPhone(text),
    skills: extractSkills(text),
    location: extractLocation(text),
    yearsOfExperience: extractYearsOfExperience(text),
    ctcCurrent: extractCurrentCTC(text),
    ctcExpected: extractExpectedCTC(text),
    noticePeriod: extractNoticePeriod(text),
    employmentType: extractEmploymentType(text),
    designation: extractDesignation(text),
    company: extractCompany(text),
    education: extractEducation(text),
    resumeText: text
  };
}

module.exports = {
  nameFromFileName,
  extractEmail,
  extractPhone,
  extractName,
  extractSkills,
  extractLocation,
  extractYearsOfExperience,
  extractCurrentCTC,
  extractExpectedCTC,
  extractNoticePeriod,
  extractEmploymentType,
  extractDesignation,
  extractCompany,
  extractEducation,
  parseResumeText
};
