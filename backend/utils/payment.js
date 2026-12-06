const mongoose = require('mongoose');
const User = require('../models/User');

const toPaise = (amount) => {
  if (!['string', 'number'].includes(typeof amount) || !/^\d+(\.\d{1,2})?$/.test(String(amount).trim())) {
    return null;
  }
  const paise = Math.round(Number(amount) * 100);
  return Number.isSafeInteger(paise) && paise > 0 ? paise : null;
};

const paymentError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const validId = (id) => typeof id === 'string' && mongoose.isObjectIdOrHexString(id);

const balanceAtLeast = (field, amount) => ({
  $expr: { $gte: [{ $round: [`$${field}`, 2] }, amount] },
});

const adjustBalance = (amounts) => [{
  $set: Object.fromEntries(Object.entries(amounts).map(([field, amount]) => [
    field, { $round: [{ $add: [`$${field}`, amount] }, 2] },
  ])),
}];

// A write to the student's account makes ledger changes and a concurrent freeze serialize.
async function lockStudentWallet(studentId, session, requirements) {
  const result = await User.updateOne({ _id: studentId, role: 'student', ...requirements },
    { $inc: { walletActivityVersion: 1 } }, { session, timestamps: false });
  if (!result.matchedCount) throw paymentError(403, 'The student wallet is locked or unavailable.');
}

module.exports = { toPaise, paymentError, validId, balanceAtLeast, adjustBalance, lockStudentWallet };
