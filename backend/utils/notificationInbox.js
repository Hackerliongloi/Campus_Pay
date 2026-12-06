const receiptTitles = ['Payment received', 'Payment sent', 'Purchase refunded'];

const inboxEntries = { $nor: [{ type: 'transaction', title: { $in: receiptTitles } }] };

module.exports = { inboxEntries };
