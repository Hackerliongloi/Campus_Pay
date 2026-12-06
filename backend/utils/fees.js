const Transaction = require('../models/Transaction');

const STUDENT_LIMIT_PAISE = 8000;

const getStudentFeeTotal = async (studentId, session) => {
  const [summary] = await Transaction.aggregate([
    { $match: {
      feeAdjustmentPaise: { $type: 'number' },
      status: 'success',
      $or: [{ sender: studentId, type: 'pay' }, { receiver: studentId, type: 'refund' }],
    } },
    { $group: { _id: null, totalPaise: { $sum: '$feeAdjustmentPaise' } } },
  ]).session(session || null);
  return summary?.totalPaise || 0;
};

module.exports = { getStudentFeeTotal, STUDENT_LIMIT_PAISE };
