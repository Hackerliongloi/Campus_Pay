const Transaction = require('../models/Transaction');

const STUDENT_DAILY_LIMIT_PAISE = 80000;
const INDIA_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const netPaymentPaise = {
  $multiply: [{ $round: [{ $multiply: ['$amount', 100] }, 0] }, { $cond: [{ $eq: ['$type', 'refund'] }, -1, 1] }],
};

function studentSpendingDay(now = new Date()) {
  const start = Math.floor((now.getTime() + INDIA_OFFSET_MS) / DAY_MS) * DAY_MS - INDIA_OFFSET_MS;
  return { start: new Date(start), end: new Date(start + DAY_MS) };
}

async function getStudentDailySpending(studentId, { start, end }, session) {
  const day = { $gte: start, $lt: end };
  const [summary] = await Transaction.aggregate([
    { $match: {
      createdAt: day, status: 'success',
      $or: [{ sender: studentId, type: 'pay' }, { receiver: studentId, type: 'refund', originalPayment: { $ne: null } }],
    } },
    { $lookup: { from: Transaction.collection.name, localField: 'originalPayment', foreignField: '_id', as: 'original' } },
    { $match: {
      $or: [{ type: 'pay' }, { type: 'refund', original: { $elemMatch: { sender: studentId, type: 'pay', createdAt: day } } }],
    } },
    { $group: { _id: null, totalPaise: { $sum: netPaymentPaise } } },
  ]).session(session || null);
  return Math.max(0, summary?.totalPaise || 0);
}

async function getStudentTotalSpending(studentId) {
  const [summary] = await Transaction.aggregate([
    { $match: {
      status: 'success',
      $or: [{ sender: studentId, type: 'pay' }, { receiver: studentId, type: 'refund' }],
    } },
    { $group: { _id: null, totalPaise: { $sum: netPaymentPaise } } },
  ]);
  return Math.max(0, summary?.totalPaise || 0);
}

const getStudentFeeTotal = async (studentId, session) => {
  const [summary] = await Transaction.aggregate([
    { $match: {
      feeAdjustmentPaise: { $type: 'number' },
      status: 'success',
      $or: [{ sender: studentId, type: { $in: ['pay', 'fee_payment'] } }, { receiver: studentId, type: 'refund' }],
    } },
    { $group: { _id: null, totalPaise: { $sum: '$feeAdjustmentPaise' } } },
  ]).session(session || null);
  return summary?.totalPaise || 0;
};

module.exports = { getStudentFeeTotal, getStudentDailySpending, getStudentTotalSpending, studentSpendingDay, STUDENT_DAILY_LIMIT_PAISE };
