const { extractName, extractEmail, nameFromFileName } = require('../../utils/resumeParser');

describe('extractName', () => {
  it('reads names written in capitals (the most common miss)', () => {
    expect(extractName('PRAFUL GUPTA\n+91 9876543210 | praful@gmail.com')).toBe('Praful Gupta');
    expect(extractName('WILLIAM TOM JACOB\nBangalore')).toBe('William Tom Jacob');
  });
  it('cuts contact details off the name line', () => {
    expect(extractName('Asha Rao | +91 98765 43210 | asha@x.com')).toBe('Asha Rao');
    expect(extractName('RAHUL KUMAR+91-9876543210')).toBe('Rahul Kumar');
    expect(extractName('Name: Onkar Thete')).toBe('Onkar Thete');
  });
  it('handles initials, four-word names and names written together', () => {
    expect(extractName('A. KUMAR SINGH')).toBe('A. Kumar Singh');
    expect(extractName('Shravan Kumar Singh Padhar')).toBe('Shravan Kumar Singh Padhar');
    expect(extractName('RahulSharma\nrahul@x.com')).toBe('Rahul Sharma');
  });
  it('skips headings, job titles, dates and sentences', () => {
    expect(extractName('PROFESSIONAL SUMMARY\nSoftware Engineer\nAsha Rao')).toBe('Asha Rao');
    expect(extractName('Date 2023 - 2024\nAsha Rao')).toBe('Asha Rao');
    expect(extractName('Hardworking and dedicated person.\nAsha Rao')).toBe('Asha Rao');
  });
  it('trusts a single word only as the whole first line', () => {
    expect(extractName('PRAFUL\nsomething')).toBe('Praful');
    expect(extractName('Bangalore, India\nPraful')).toBe('');
  });
});

describe('extractEmail', () => {
  it('stops at the TLD when the address runs into the next text', () => {
    expect(extractEmail('Asha\nasha1234@gmail.com9876543210LinkedIn')).toBe('asha1234@gmail.com');
    expect(extractEmail('Asha\nAsha.Rao@Gmail.comLinkedIn')).toBe('asha.rao@gmail.com');
  });
  it('finds an address at the end of the resume and one written in capitals', () => {
    expect(extractEmail(`${'line\n'.repeat(40)}contact: asha@x.in`)).toBe('asha@x.in');
    expect(extractEmail('ASHA RAO\nASHA@GMAIL.COM')).toBe('asha@gmail.com');
  });
});

describe('nameFromFileName', () => {
  it('turns a resume file name into a name', () => {
    expect(nameFromFileName('Praful Gupta - CV.pdf')).toBe('Praful Gupta');
    expect(nameFromFileName('Resume_Asha_Rao (1).pdf')).toBe('Asha Rao');
    expect(nameFromFileName('ONKAR THETE CV.pdf')).toBe('Onkar Thete');
  });
  it('gives nothing when the file name has no name in it', () => {
    expect(nameFromFileName('CV.pdf')).toBe('');
    expect(nameFromFileName('resume_final_2024.pdf')).toBe('');
  });
});
