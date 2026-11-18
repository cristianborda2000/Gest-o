'use strict';
const { PDFDocument } = require('pdfkit');
const money = value => {
  const cents = BigInt(value);
  return `R$ ${new Intl.NumberFormat('pt-BR').format(cents / 100n)},${String(cents % 100n).padStart(2, '0')}`;
};
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value.split('-').reverse().join('/') : '';
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[\u2010-\u2015]/g, '-').trim();
const margin = 52;

// Render only the immutable snapshot recorded with the confirmed payment.
function renderReceipt(receipt) {
  if (!receipt?.id || !receipt.number || !receipt.issuer?.cnpj || !receipt.customer?.company_name ||
      !['entry', 'balance'].includes(receipt.installment) || !date(receipt.paid_on) ||
      !['amount_cents', 'total_cents', 'remaining_cents'].every(key => Number.isSafeInteger(receipt[key]) && receipt[key] >= 0) ||
      receipt.amount_cents <= 0 || receipt.amount_cents > receipt.total_cents) throw new Error('INVALID_RECEIPT');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin, bufferPages: true, info: {
      Title: `Recibo ${clean(receipt.number)}`, Author: clean(receipt.issuer.brand),
      Subject: 'Recebimento de serviço de implementação', CreationDate: new Date(receipt.issued_at)
    } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    const width = doc.page.width - margin * 2;
    const write = (value, { x = margin, y = doc.y, size = 10, bold = false, color = '#000000', ...options } = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color)
        .text(clean(value), x, y, { width, lineGap: 3, ...options });
    };
    const label = (value, options) => write(value.toUpperCase(), { size: 8, bold: true, characterSpacing: 0.8, ...options });
    const rule = (y, weight = 0.5, color = '#B8B8B8') => {
      doc.save().lineWidth(weight).strokeColor(color).moveTo(margin, y).lineTo(margin + width, y).stroke().restore();
    };
    const entry = receipt.installment === 'entry';
    write(receipt.issuer.brand, { size: 16, bold: true, characterSpacing: 1.1 });
    rule(doc.y + 8, 1.4, '#000000');
    write('Recibo de pagamento', { y: doc.y + 26, size: 29, bold: true });
    write(entry ? 'Entrada de 50%' : 'Parcela final de 50%', { size: 11, color: '#424242' });

    const metadataY = doc.y + 20;
    const dateColumn = { x: margin + width - 125, width: 125, align: 'right' };
    label('Número do recibo', { y: metadataY });
    write(receipt.number, { width: width - 150, size: 10 });
    const numberBottom = doc.y;
    label('Data do recebimento', { ...dateColumn, y: metadataY });
    write(date(receipt.paid_on), { ...dateColumn, size: 10 });
    const partiesRuleY = Math.max(numberBottom, doc.y) + 18;
    rule(partiesRuleY);

    const columnGap = 30;
    const columnWidth = (width - columnGap) / 2;
    const issuerColumn = { width: columnWidth };
    const customerColumn = { x: margin + columnWidth + columnGap, width: columnWidth };
    const partiesY = partiesRuleY + 16;
    const address = [clean(receipt.issuer.address), clean(receipt.issuer.postal_code) && `CEP ${clean(receipt.issuer.postal_code)}`].filter(Boolean).join(' - ');
    label('Prestador do serviço', { ...issuerColumn, y: partiesY });
    write(receipt.issuer.legal_name, { ...issuerColumn, y: doc.y + 2, size: 11, bold: true });
    write(`CNPJ: ${receipt.issuer.cnpj}`, issuerColumn);
    if (address) write(address, issuerColumn);
    const issuerBottom = doc.y;
    label('Cliente', { ...customerColumn, y: partiesY });
    write(receipt.customer.company_name, { ...customerColumn, y: doc.y + 2, size: 11, bold: true });
    if (receipt.customer.email) write(`E-mail: ${receipt.customer.email}`, customerColumn);
    if (receipt.customer.phone) write(`Contato: ${receipt.customer.phone}`, customerColumn);
    const serviceRuleY = Math.max(issuerBottom, doc.y) + 18;
    rule(serviceRuleY);

    label('Serviço', { y: serviceRuleY + 16 });
    write(receipt.service, { y: doc.y + 2, size: 11, bold: true });
    write(`Recebemos de ${clean(receipt.customer.company_name)} o valor de ${money(receipt.amount_cents)}, referente à ${entry ? 'entrada' : 'parcela final'} do serviço descrito neste recibo.`, { y: doc.y + 8, size: 11 });

    const rows = [
      ['Valor total contratado', money(receipt.total_cents)],
      ['Valor recebido', money(receipt.amount_cents), true],
      ['Saldo restante após este pagamento', money(receipt.remaining_cents)]
    ];
    const summaryHeight = 115;
    if (doc.y + summaryHeight + 85 > doc.page.height - margin) doc.addPage();
    const amountWidth = 210;
    let rowTop = doc.y + 18;
    rule(rowTop, 1, '#000000');
    for (const [title, value, highlight] of rows) {
      const rowHeight = highlight ? 42 : 34;
      write(title, { y: rowTop + (highlight ? 14 : 11), size: highlight ? 11 : 10, bold: highlight, width: width - amountWidth - 10 });
      write(value, { x: margin + width - amountWidth, y: rowTop + (highlight ? 10 : 9), width: amountWidth, size: highlight ? 16 : 12, bold: true, align: 'right' });
      rowTop += rowHeight;
      rule(rowTop);
    }

    let detailsY = rowTop + 16;
    if (receipt.method) {
      write(`Forma de pagamento: ${receipt.method}`, { y: detailsY });
      detailsY = doc.y + 3;
    }
    if (receipt.remaining_cents > 0 && date(receipt.balance_due_date)) {
      write(`Vencimento combinado do saldo: ${date(receipt.balance_due_date)}`, { y: detailsY, bold: true });
    }

    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const footerY = doc.page.height - 38;
      rule(footerY - 8);
      write(receipt.issuer.brand, { y: footerY, size: 8, bold: true, lineBreak: false });
      write(`${i + 1}/${range.count}`, { y: footerY, size: 8, align: 'right', lineBreak: false });
      doc.page.margins.bottom = bottom;
    }
    doc.end();
  });
}
module.exports = { renderReceipt };
