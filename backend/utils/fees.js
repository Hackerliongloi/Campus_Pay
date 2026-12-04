const Transaction = require('../models/Transaction');

const getStudentFeeTotal = async (studentId) => {
  const [summary] = await Transaction.aggregate([
    { $match: {
      feeAdjustmentPaise: { $type: 'number' },
      $or: [{ sender: studentId, type: 'pay' }, { receiver: studentId, type: 'refund' }],
    } },
    { $group: { _id: null, totalPaise: { $sum: '$feeAdjustmentPaise' } } },
  ]);
  return summary?.totalPaise || 0;
};

module.exports = { getStudentFeeTotal };
