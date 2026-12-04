const mongoose = require('mongoose');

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

module.exports = { toPaise, paymentError, validId, balanceAtLeast, adjustBalance };
