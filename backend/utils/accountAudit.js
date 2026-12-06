const AccountEvent = require('../models/AccountEvent');
const Transaction = require('../models/Transaction');
const Bill = require('../models/Bill');
const Complaint = require('../models/Complaint');

async function recordAccountEvent(event, session) {
  await AccountEvent.create([event], { session });
}

const size = 40;
const recent = { createdAt: -1, _id: -1 };
const txActions = { pay: 'Payment', refund: 'Refund', redeem: 'Payout requested', send: 'Transfer',
  add: 'Balance added', fee_payment: 'Institute fee payment' };

async function inspectActivity(account) {
  const staff = account.role === 'subadmin';
  const eventMatch = staff ? { $or: [{ account: account._id }, { actor: account._id }] } : { account: account._id };
  const ticketMatch = staff ? { $or: [{ escalatedBy: account._id }, { resolvedBy: account._id, status: 'resolved' }] }
    : { student: account._id };
  const [changes, transactions, bills, tickets] = await Promise.all([
    AccountEvent.find(eventMatch).sort(recent).limit(size).populate('actor', 'name role').lean(),
    staff ? [] : Transaction.find({ $or: [{ sender: account._id }, { receiver: account._id }] })
      .select('transaction_id type status amount sender createdAt').populate('sender', 'name role').sort(recent).limit(size).lean(),
    account.role === 'vendor' ? Bill.find({ vendor: account._id }).select('amount createdAt canceledAt')
      .sort(recent).limit(size).lean() : [],
    Complaint.find(ticketMatch).select('createdAt updatedAt status escalatedAt +escalatedBy resolvedBy')
      .populate('escalatedBy resolvedBy', 'name role').sort(staff ? { updatedAt: -1, _id: -1 } : recent).limit(size).lean(),
  ]);
  const ownsAction = actor => !staff || account._id.equals(actor?._id);

  return [
    { id: 'account-created', action: 'Account created', at: account.createdAt },
    ...changes.map(row => ({
      id: String(row._id), action: row.action, at: row.createdAt,
      actor: row.actor, from: row.from, to: row.to, amountPaise: row.amountPaise, reference: row.reference,
    })),
    ...transactions.map(row => ({
      id: String(row._id), action: txActions[row.type] || 'Wallet transaction',
      at: row.createdAt, actor: row.sender, amountPaise: Math.round(row.amount * 100), reference: row.transaction_id,
      to: row.type !== 'redeem' ? row.status : undefined,
    })),
    ...bills.flatMap(row => [
      { id: String(row._id), action: 'Payment QR created', at: row.createdAt, amountPaise: Math.round(row.amount * 100) },
      ...(row.canceledAt ? [{ id: row._id + '-canceled', action: 'Payment QR canceled', at: row.canceledAt }] : []),
    ]),
    ...tickets.flatMap(row => [
      ...(!staff ? [{ id: String(row._id), action: 'Support ticket opened', at: row.createdAt }] : []),
      ...(row.escalatedAt && ownsAction(row.escalatedBy) ? [{ id: row._id + '-escalated', action: 'Support ticket escalated', at: row.escalatedAt, actor: row.escalatedBy }] : []),
      ...(row.status === 'resolved' && ownsAction(row.resolvedBy)
        ? [{ id: row._id + '-resolved', action: 'Support ticket resolved', at: row.updatedAt, actor: row.resolvedBy }] : []),
    ]),
  ].filter(row => row.at).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, size);
}

module.exports = { recordAccountEvent, inspectActivity };
