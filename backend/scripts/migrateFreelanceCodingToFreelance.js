// One-off: retire the employment type 'FREELANCE CODING'. Every candidate and role that holds it becomes
// 'Freelance' (role codes starting with F are now always Freelance, see utils/employmentRegistry.js).
//
// Only touches the candidate and role records. The registry change itself (Freelance becomes the F-prefix
// type, FREELANCE CODING stops being one) is made through PATCH /api/employment-types so the running
// server's in-memory registry refreshes at the same time.
//
// Dry run by default: prints what it would change and writes nothing. Add --apply to write.
// Usage: node scripts/migrateFreelanceCodingToFreelance.js [--apply]
const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config();

const Candidate = require('../models/Candidate');
const Role = require('../models/Role');

const OLD = 'FREELANCE CODING';
const NEW = 'Freelance';

async function main() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) { console.error('MONGO_URI is not set.'); process.exit(1); }
  await mongoose.connect(process.env.MONGO_URI);

  const [candidates, roles] = await Promise.all([
    Candidate.countDocuments({ employmentType: OLD }),
    Role.find({ empType: OLD }, 'code').lean()
  ]);
  console.log(`candidates with "${OLD}": ${candidates} | roles: ${roles.length} ${JSON.stringify(roles.map((r) => r.code))}`);

  if (!apply) {
    console.log('Dry run, nothing written. Re-run with --apply to write.');
  } else {
    // Raw updates: no save hooks, so the change is exactly this one field.
    const c = await Candidate.updateMany({ employmentType: OLD }, { $set: { employmentType: NEW } });
    const r = await Role.collection.updateMany({ empType: OLD }, { $set: { empType: NEW } });
    console.log(`Written: ${c.modifiedCount} candidates, ${r.modifiedCount} roles now "${NEW}".`);
  }
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err.message); process.exit(1); });
