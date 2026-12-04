const InstituteFund = require('../models/InstituteFund');

const INITIAL_FUND_ID = '000000000000000000000001';

const getInstituteFund = async () => {
  const existing = await InstituteFund.findOne().sort({ _id: 1 });
  if (existing) return existing;

  try {
    return await InstituteFund.findOneAndUpdate(
      { _id: INITIAL_FUND_ID },
      { $setOnInsert: { balance: 0 } },
      { upsert: true, new: true }
    );
  } catch (err) {
    if (err.code !== 11000) throw err;
    return InstituteFund.findById(INITIAL_FUND_ID);
  }
};

module.exports = { getInstituteFund };
