const PDFDocument = require('pdfkit');
const path = require('node:path');
const mark = path.join(__dirname, '..', 'branding', 'campus-pay.png');

const date = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
});
const time = new Intl.DateTimeFormat('en-IN', {
  hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata',
});
const number = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clean = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
const ink = '#122347';
const muted = '#50627C';
const blue = '#184CCB';
const margin = 44;

function statementWriter(user, totalPaise) {
  const doc = new PDFDocument({
    size: 'A4', margin,
    info: { Title: 'Campus Pay transaction statement', Author: 'Campus Pay' },
  });
  const width = doc.page.width - margin * 2;
  const bottom = doc.page.height - margin - 32;
  const columns = [
    { label: 'Date / IST', x: margin + 10, width: 90 },
    { label: 'Activity / Reference', x: margin + 112, width: 220 },
    { label: 'Amount (INR)', x: margin + 341, width: 76, align: 'right' },
    { label: 'Fee change', x: margin + 424, width: 72, align: 'right' },
  ];
  let rowY;
  let pageNo = 0;

  const label = (text, x, y, options = {}) => doc.text(clean(text), x, y, {
    lineBreak: false, ellipsis: true, ...options,
  });

  function page(first = false) {
    pageNo++;
    doc.image(mark, margin, 35, { width: 23 });
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('CAMPUS PAY', margin + 31, 41);
    doc.fillColor(ink).fontSize(first ? 25 : 17).text('Transaction statement', margin, 63);
    doc.fillColor(muted).font('Helvetica').fontSize(10);
    label(`${user.name}  |  ${user.email}`, margin, first ? 98 : 87, { width });
    if (first) {
      label(`Generated ${date.format(new Date())} (IST)`, margin, 115, { width });
      doc.roundedRect(margin, 138, width, 45, 7).fill('#D7F2E7');
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(11);
      label(`Canteen fee balance: INR ${number.format(totalPaise / 100)}`, margin + 12, 156, { width: width - 24 });
    }

    rowY = first ? 202 : 110;
    doc.rect(margin, rowY, width, 25).fill(blue);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#FFFFFF');
    columns.forEach(({ label: title, ...column }) => {
      const { x, ...options } = column;
      label(title, x, rowY + 8, options);
    });
    rowY += 25;

    doc.strokeColor('#DCE5F1').moveTo(margin, bottom + 10).lineTo(margin + width, bottom + 10).stroke();
    doc.font('Helvetica').fontSize(9).fillColor(muted);
    label('Campus Pay  |  Student wallet', margin, bottom + 19, { width: 220 });
    label(`Page ${pageNo}`, margin + width - 75, bottom + 19, { width: 75, align: 'right' });
  }

  function write(row) {
    if (rowY + 37 > bottom) {
      doc.addPage();
      page();
    }
    const debit = String(row.sender?._id) === String(user._id);
    const other = debit ? row.receiver?.name : row.sender?.name;
    const actions = { refund: 'Refund', pay: 'Payment', fee_payment: 'Institute fee payment' };
    const action = actions[row.type] || 'Transfer';
    const timestamp = new Date(row.createdAt);
    const signedAmount = `${debit ? '-' : '+'}${number.format(row.amount)}`;
    const fee = typeof row.feeAdjustmentPaise === 'number'
      ? `${row.feeAdjustmentPaise < 0 ? '-' : '+'}${number.format(Math.abs(row.feeAdjustmentPaise) / 100)}` : '-';
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(10);
    label(`${action}${other ? ' - ' + other : ''}`, columns[1].x, rowY + 7, { width: columns[1].width });
    label(signedAmount, columns[2].x, rowY + 7, { width: columns[2].width, align: 'right' });
    label(fee, columns[3].x, rowY + 7, { width: columns[3].width, align: 'right' });
    doc.fillColor(muted).font('Helvetica').fontSize(9);
    label(date.format(timestamp), columns[0].x, rowY + 7, { width: columns[0].width });
    label(time.format(timestamp), columns[0].x, rowY + 20, { width: columns[0].width });
    label(`${row.transaction_id || row._id}  |  ${row.status}`, columns[1].x, rowY + 21, { width: columns[1].width });
    rowY += 37;
    doc.strokeColor('#DCE5F1').moveTo(margin, rowY).lineTo(margin + width, rowY).stroke();
  }

  function end(empty) {
    if (empty) {
      doc.fillColor(muted).font('Helvetica').fontSize(11);
      label('No transactions to show.', margin + 10, rowY + 14, { width: width - 20 });
    }
    doc.end();
  }

  page(true);
  return { doc, write, end };
}

module.exports = { statementWriter };
